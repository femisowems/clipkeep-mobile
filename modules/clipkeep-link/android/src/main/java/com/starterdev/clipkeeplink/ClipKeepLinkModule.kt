package com.starterdev.clipkeeplink

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.provider.Settings
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue

/**
 * ClipKeepLink — the native half of device linking v1.
 *
 * Bonjour discovery/registration (`_clipkeep._tcp`) via
 * NsdManager and raw TCP client/server sockets. No
 * third-party native dependency: react-native-tcp-socket and
 * the zeroconf libraries are not proven on RN 0.88's new
 * architecture, and this surface is small enough to own.
 *
 * The module is a byte pipe with events; every protocol
 * decision (pairing, crypto, sync) lives in JS
 * (src/lib/link). Bytes cross the bridge base64-encoded in
 * both directions — a 256 KiB blob chunk is a ~341 KiB
 * string, well inside bridge limits, and framing/crypto in
 * JS never has to care about socket chunk boundaries.
 *
 * Threading: one accept thread, one reader thread per
 * connection, sends serialized per connection on a shared
 * IO executor. A send promise resolves only after the bytes
 * are written and flushed, which is the backpressure the JS
 * blob loop relies on. NSD resolve calls are serialized
 * through a queue because older Android versions allow only
 * one resolve at a time.
 */
class ClipKeepLinkModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val nsdManager: NsdManager
    get() = context.getSystemService(Context.NSD_SERVICE) as NsdManager

  private val ioExecutor = Executors.newCachedThreadPool { runnable ->
    Thread(runnable, "clipkeep-link-io").apply { isDaemon = true }
  }

  private var serverSocket: ServerSocket? = null
  private var registrationListener: NsdManager.RegistrationListener? = null
  private var discoveryListener: NsdManager.DiscoveryListener? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var multicastLockHolders = 0

  private class Connection(val id: String, val socket: Socket) {
    val sendLock = Any()
    @Volatile var closed = false
  }

  private val connections = ConcurrentHashMap<String, Connection>()
  private val resolveQueue = LinkedBlockingQueue<NsdServiceInfo>()
  @Volatile private var resolveWorkerRunning = false

  override fun definition() = ModuleDefinition {
    Name("ClipKeepLink")

    Events("onConnection", "onData", "onClose", "onServiceFound", "onServiceLost")

    OnDestroy {
      stopDiscoveryInternal()
      stopServerInternal()
      for (connection in connections.values) closeConnection(connection, null, notify = false)
      connections.clear()
    }

    AsyncFunction("startServer") { port: Int, serviceName: String, txt: Map<String, String>, promise: Promise ->
      ioExecutor.execute {
        try {
          val result = startServerInternal(port, serviceName, txt)
          promise.resolve(result)
        } catch (e: Exception) {
          promise.reject("ERR_LINK_SERVER", e.message ?: "Could not start listening.", e)
        }
      }
    }

    AsyncFunction("stopServer") { promise: Promise ->
      ioExecutor.execute {
        stopServerInternal()
        promise.resolve(null)
      }
    }

    AsyncFunction("startDiscovery") { promise: Promise ->
      try {
        startDiscoveryInternal()
        promise.resolve(null)
      } catch (e: Exception) {
        promise.reject("ERR_LINK_DISCOVERY", e.message ?: "Discovery failed.", e)
      }
    }

    AsyncFunction("stopDiscovery") { promise: Promise ->
      stopDiscoveryInternal()
      promise.resolve(null)
    }

    AsyncFunction("connect") { host: String, port: Int, promise: Promise ->
      ioExecutor.execute {
        try {
          val socket = Socket()
          socket.tcpNoDelay = true
          socket.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
          val connection = createConnection(socket)
          startReader(connection)
          promise.resolve(connection.id)
        } catch (e: Exception) {
          promise.reject("ERR_LINK_CONNECT", e.message ?: "Could not connect.", e)
        }
      }
    }

    AsyncFunction("send") { connectionId: String, dataB64: String, promise: Promise ->
      val connection = connections[connectionId]
      if (connection == null || connection.closed) {
        promise.reject("ERR_LINK_CLOSED", "Connection is closed.", null)
        return@AsyncFunction
      }
      ioExecutor.execute {
        try {
          val bytes = Base64.decode(dataB64, Base64.NO_WRAP)
          synchronized(connection.sendLock) {
            val out = connection.socket.getOutputStream()
            out.write(bytes)
            out.flush()
          }
          promise.resolve(null)
        } catch (e: Exception) {
          promise.reject("ERR_LINK_SEND", e.message ?: "Send failed.", e)
          closeConnection(connection, e.message, notify = true)
        }
      }
    }

    AsyncFunction("close") { connectionId: String, promise: Promise ->
      connections[connectionId]?.let { closeConnection(it, null, notify = true) }
      promise.resolve(null)
    }

    AsyncFunction("deviceName") { promise: Promise ->
      val name = try {
        Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)
      } catch (_: Exception) {
        null
      }
      promise.resolve(name?.takeIf { it.isNotBlank() } ?: Build.MODEL ?: "Android phone")
    }

    AsyncFunction("localAddress") { promise: Promise ->
      promise.resolve(localIpv4Address())
    }
  }

  // MARK: - Server + advertisement

  private fun startServerInternal(
    requestedPort: Int,
    serviceName: String,
    txt: Map<String, String>,
  ): Map<String, Any> {
    stopServerInternal()
    val socket = try {
      ServerSocket(requestedPort)
    } catch (_: IOException) {
      // The preferred port is taken (another ClipKeep, a
      // stale listener): fall back to an ephemeral port.
      // Discovery carries the real port either way; only the
      // manual-IP fallback needs the UI to show it.
      ServerSocket(0)
    }
    socket.reuseAddress = true
    serverSocket = socket
    val port = socket.localPort

    ioExecutor.execute {
      while (!socket.isClosed) {
        try {
          val client = socket.accept()
          client.tcpNoDelay = true
          val connection = createConnection(client)
          // Announce before the reader starts: the peer's
          // hello can arrive immediately, and JS must have
          // the session registered before any onData event.
          sendEvent(
            "onConnection",
            mapOf(
              "connectionId" to connection.id,
              "host" to (client.inetAddress?.hostAddress ?: ""),
              "port" to client.port,
            ),
          )
          startReader(connection)
        } catch (_: IOException) {
          // Listener closed (stopServer) or a transient
          // accept failure; the loop condition decides.
          if (socket.isClosed) break
        }
      }
    }

    val advertised = registerService(serviceName, port, txt)
    return mapOf("port" to port, "advertised" to advertised)
  }

  /**
   * Register the Bonjour service and wait briefly for the
   * outcome. Registration failure is not fatal — the socket
   * is listening and manual-IP linking still works — so this
   * reports `advertised` instead of throwing.
   */
  private fun registerService(serviceName: String, port: Int, txt: Map<String, String>): Boolean {
    acquireMulticastLock()
    val info = NsdServiceInfo().apply {
      this.serviceName = serviceName
      serviceType = SERVICE_TYPE
      this.port = port
      for ((key, value) in txt) setAttribute(key, value)
    }
    val latch = java.util.concurrent.CountDownLatch(1)
    val registered = java.util.concurrent.atomic.AtomicBoolean(false)
    val listener = object : NsdManager.RegistrationListener {
      override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {
        registered.set(true)
        latch.countDown()
      }

      override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
        latch.countDown()
      }

      override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) {}

      override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
    }
    registrationListener = listener
    return try {
      nsdManager.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
      latch.await(REGISTER_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
      registered.get()
    } catch (_: Exception) {
      false
    }
  }

  private fun stopServerInternal() {
    registrationListener?.let { listener ->
      try {
        nsdManager.unregisterService(listener)
      } catch (_: Exception) {
        // Never registered, or already gone.
      }
    }
    registrationListener = null
    try {
      serverSocket?.close()
    } catch (_: IOException) {
      // Already closed.
    }
    serverSocket = null
    releaseMulticastLock()
  }

  // MARK: - Discovery

  private fun startDiscoveryInternal() {
    if (discoveryListener != null) return
    acquireMulticastLock()
    val listener = object : NsdManager.DiscoveryListener {
      override fun onDiscoveryStarted(serviceType: String) {}

      override fun onDiscoveryStopped(serviceType: String) {}

      override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
        discoveryListener = null
        releaseMulticastLock()
      }

      override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}

      override fun onServiceFound(serviceInfo: NsdServiceInfo) {
        // Resolve off the callback thread, serialized: NSD
        // historically allows one resolve at a time and
        // fails concurrent ones with FAILURE_ALREADY_ACTIVE.
        resolveQueue.offer(serviceInfo)
        ensureResolveWorker()
      }

      override fun onServiceLost(serviceInfo: NsdServiceInfo) {
        sendEvent("onServiceLost", mapOf("name" to (serviceInfo.serviceName ?: "")))
      }
    }
    discoveryListener = listener
    nsdManager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
  }

  private fun stopDiscoveryInternal() {
    discoveryListener?.let { listener ->
      try {
        nsdManager.stopServiceDiscovery(listener)
      } catch (_: Exception) {
        // Discovery never started, or already stopped.
      }
    }
    discoveryListener = null
    releaseMulticastLock()
  }

  private fun ensureResolveWorker() {
    if (resolveWorkerRunning) return
    resolveWorkerRunning = true
    ioExecutor.execute {
      try {
        while (true) {
          val service = resolveQueue.poll(
            RESOLVE_IDLE_MS,
            java.util.concurrent.TimeUnit.MILLISECONDS,
          ) ?: break
          resolveService(service)
        }
      } finally {
        resolveWorkerRunning = false
        if (resolveQueue.isNotEmpty()) ensureResolveWorker()
      }
    }
  }

  private fun resolveService(service: NsdServiceInfo) {
    val latch = java.util.concurrent.CountDownLatch(1)
    val listener = object : NsdManager.ResolveListener {
      override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
        latch.countDown()
      }

      override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
        try {
          val host = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            serviceInfo.hostAddresses.firstOrNull()?.hostAddress
          } else {
            @Suppress("DEPRECATION")
            serviceInfo.host?.hostAddress
          }
          if (host != null) {
            val txt = mutableMapOf<String, String>()
            for ((key, value) in serviceInfo.attributes) {
              if (value != null) txt[key] = String(value, Charsets.UTF_8)
            }
            sendEvent(
              "onServiceFound",
              mapOf(
                "name" to (serviceInfo.serviceName ?: ""),
                "host" to host,
                "port" to serviceInfo.port,
                "txt" to txt,
              ),
            )
          }
        } finally {
          latch.countDown()
        }
      }
    }
    try {
      @Suppress("DEPRECATION")
      nsdManager.resolveService(service, listener)
      latch.await(RESOLVE_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
    } catch (_: Exception) {
      // A service that will not resolve simply never appears
      // in the list; the next discovery round retries it.
    }
  }

  // MARK: - Connections

  private fun createConnection(socket: Socket): Connection {
    val connection = Connection(UUID.randomUUID().toString(), socket)
    connections[connection.id] = connection
    return connection
  }

  private fun startReader(connection: Connection) {
    ioExecutor.execute { readLoop(connection) }
  }

  private fun readLoop(connection: Connection) {
    val buffer = ByteArray(READ_CHUNK_BYTES)
    try {
      val input = connection.socket.getInputStream()
      while (!connection.closed) {
        val read = input.read(buffer)
        if (read < 0) break
        if (read == 0) continue
        val chunk = buffer.copyOf(read)
        sendEvent(
          "onData",
          mapOf(
            "connectionId" to connection.id,
            "dataB64" to Base64.encodeToString(chunk, Base64.NO_WRAP),
          ),
        )
      }
      closeConnection(connection, null, notify = true)
    } catch (e: IOException) {
      closeConnection(connection, e.message, notify = true)
    }
  }

  private fun closeConnection(connection: Connection, error: String?, notify: Boolean) {
    if (connection.closed) return
    connection.closed = true
    connections.remove(connection.id)
    try {
      connection.socket.close()
    } catch (_: IOException) {
      // Already closed.
    }
    if (notify) {
      val payload = mutableMapOf<String, Any?>("connectionId" to connection.id)
      if (error != null) payload["error"] = error
      try {
        sendEvent("onClose", payload)
      } catch (_: Exception) {
        // The JS runtime is gone (teardown); nothing to notify.
      }
    }
  }

  // MARK: - Helpers

  @Synchronized
  private fun acquireMulticastLock() {
    multicastLockHolders += 1
    if (multicastLock?.isHeld == true) return
    try {
      val wifi = context.applicationContext
        .getSystemService(Context.WIFI_SERVICE) as WifiManager
      multicastLock = wifi.createMulticastLock("clipkeep-link").apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {
      // Without the lock, discovery may still work on many
      // devices; it is an aid, not a requirement.
    }
  }

  @Synchronized
  private fun releaseMulticastLock() {
    multicastLockHolders = maxOf(0, multicastLockHolders - 1)
    if (multicastLockHolders > 0) return
    try {
      if (multicastLock?.isHeld == true) multicastLock?.release()
    } catch (_: Exception) {
      // Already released.
    }
    multicastLock = null
  }

  private fun localIpv4Address(): String? {
    return try {
      val interfaces = NetworkInterface.getNetworkInterfaces()
      while (interfaces.hasMoreElements()) {
        val networkInterface = interfaces.nextElement()
        if (!networkInterface.isUp || networkInterface.isLoopback) continue
        val addresses = networkInterface.inetAddresses
        while (addresses.hasMoreElements()) {
          val address = addresses.nextElement()
          if (address is Inet4Address && !address.isLoopbackAddress) {
            return address.hostAddress
          }
        }
      }
      null
    } catch (_: Exception) {
      null
    }
  }

  companion object {
    private const val SERVICE_TYPE = "_clipkeep._tcp"
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val REGISTER_TIMEOUT_MS = 3_000L
    private const val RESOLVE_TIMEOUT_MS = 5_000L
    private const val RESOLVE_IDLE_MS = 2_000L
    private const val READ_CHUNK_BYTES = 64 * 1024
  }
}
