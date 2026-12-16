import { requireOptionalNativeModule } from 'expo-modules-core';

/**
 * The ClipKeepLink native module (modules/clipkeep-link):
 * Bonjour discovery + registration and raw TCP sockets, in
 * Kotlin, with no third-party native dependency.
 *
 * Loaded exactly like expo-network / expo-local-authentication
 * are elsewhere in this app: probe with
 * requireOptionalNativeModule BEFORE touching anything,
 * because OTA delivers this JS to binaries built before the
 * module existed, and a lazy require of a missing native
 * module is a fatal splash crash that try/catch does not
 * save (Dec 10, 2026). When the probe comes back null the
 * Linked Devices UI shows its honest "needs the new build"
 * state and nothing here is called.
 */

export interface DiscoveredService {
  /** Bonjour instance name (the peer's device name). */
  name: string;
  host: string;
  port: number;
  /** TXT record: v, id, name, plat. */
  txt: Record<string, string>;
}

export interface LinkNativeEvents {
  onConnection: { connectionId: string; host: string; port: number };
  onData: { connectionId: string; dataB64: string };
  onClose: { connectionId: string; error?: string };
  onServiceFound: DiscoveredService;
  onServiceLost: { name: string };
}

export interface LinkNativeModule {
  /** Bind the TCP listener and advertise `_clipkeep._tcp`.
   *  Resolves with the actual port and whether Bonjour
   *  registration succeeded (manual-IP linking works either
   *  way; discovery needs the advertisement). */
  startServer: (
    port: number,
    serviceName: string,
    txt: Record<string, string>,
  ) => Promise<{ port: number; advertised: boolean }>;
  stopServer: () => Promise<void>;
  startDiscovery: () => Promise<void>;
  stopDiscovery: () => Promise<void>;
  connect: (host: string, port: number) => Promise<string>;
  send: (connectionId: string, dataB64: string) => Promise<void>;
  close: (connectionId: string) => Promise<void>;
  deviceName: () => Promise<string>;
  localAddress: () => Promise<string | null>;
  addListener: <K extends keyof LinkNativeEvents>(
    event: K,
    listener: (payload: LinkNativeEvents[K]) => void,
  ) => { remove: () => void };
}

let cached: LinkNativeModule | null | undefined;

/** The native module, or null on a binary that predates it
 *  (and on iOS/web, where v1 does not ship it). */
export function linkNative(): LinkNativeModule | null {
  if (cached !== undefined) return cached;
  cached = requireOptionalNativeModule<LinkNativeModule>('ClipKeepLink');
  return cached;
}

export function linkAvailable(): boolean {
  return linkNative() !== null;
}
