/**
 * The connection kind, for the Wi-Fi-only sync gate.
 *
 * expo-network is a native module, and OTA delivers this code
 * to binaries built before the module existed — so it is
 * loaded lazily, and every failure mode (module missing on an
 * older binary, state unreadable) reads as 'unknown'. Unknown
 * never gates and never resumes: an old binary keeps syncing
 * exactly as it does today, and the gate only takes effect
 * once the follow-up EAS build with the module inside lands.
 */

export type ConnectionKind = 'wifi' | 'cellular' | 'other' | 'unknown';

interface NetworkStateLike {
  type?: string;
}

interface NetworkModuleLike {
  getNetworkStateAsync: () => Promise<NetworkStateLike>;
  addNetworkStateListener: (
    listener: (state: NetworkStateLike) => void,
  ) => { remove: () => void };
}

function loadNetwork(): NetworkModuleLike | null {
  try {
    // Lazy on purpose (see the header): a static import would
    // break older binaries the moment this file ships by OTA.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-network') as NetworkModuleLike;
  } catch {
    return null;
  }
}

function kindOf(type: string | undefined): ConnectionKind {
  switch (type) {
    case 'WIFI':
      return 'wifi';
    case 'CELLULAR':
      return 'cellular';
    case 'NONE':
    case 'UNKNOWN':
    case undefined:
      return 'unknown';
    default:
      // Ethernet, VPN, Bluetooth…: a real connection that is
      // not positively cellular, so the gate leaves it alone.
      return 'other';
  }
}

/** The current connection, or 'unknown' when it can't be read. */
export async function currentConnection(): Promise<ConnectionKind> {
  const network = loadNetwork();
  if (!network) return 'unknown';
  try {
    const state = await network.getNetworkStateAsync();
    return kindOf(state.type);
  } catch {
    return 'unknown';
  }
}

/** Subscribe to connection changes. Returns an unsubscribe
 *  function; a no-op subscription when the module is absent. */
export function subscribeConnectionChanges(
  onChange: (kind: ConnectionKind) => void,
): () => void {
  const network = loadNetwork();
  if (!network) return () => {};
  try {
    const subscription = network.addNetworkStateListener((state) => {
      onChange(kindOf(state.type));
    });
    return () => subscription.remove();
  } catch {
    return () => {};
  }
}
