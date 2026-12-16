import * as SecureStore from 'expo-secure-store';

import { getMetaValue, LINK_PEERS_KEY, setMetaValue } from '../db';
import { randomBytes } from '../protected-crypto';
import {
  base64ToBytes,
  bytesToBase64,
  identityFromSecret,
  type LinkIdentity,
  type LinkPlatform,
} from './protocol';

/**
 * Device-linking identity and pinned peers, at rest.
 *
 * - The Ed25519 secret seed lives in SecureStore (the OS
 *   keystore), like the vault key. It is minted once and
 *   never leaves the device; the public key and its derived
 *   deviceId are what discovery and pairing show.
 * - Pinned peers live in the sqlite meta table (device-
 *   local, preserved across sign-out — a link is between
 *   devices, not accounts). A pin is the whole trust
 *   decision: name and platform for display, the identity
 *   public key for verification, last seen / last sync for
 *   the Settings list. Unpairing deletes the pin; clips
 *   already synced stay where they are, and the UI says so.
 */

const SECURE_IDENTITY_KEY = 'clipkeep.linkIdentity';

let identityCache: LinkIdentity | null = null;

/** This device's link identity, minted on first use. */
export async function linkIdentity(): Promise<LinkIdentity> {
  if (identityCache) return identityCache;
  const stored = await SecureStore.getItemAsync(SECURE_IDENTITY_KEY);
  if (stored) {
    const secret = base64ToBytes(stored);
    if (secret.length === 32) {
      identityCache = identityFromSecret(secret);
      return identityCache;
    }
  }
  const secret = randomBytes(32);
  await SecureStore.setItemAsync(SECURE_IDENTITY_KEY, bytesToBase64(secret));
  identityCache = identityFromSecret(secret);
  return identityCache;
}

export interface PinnedPeer {
  deviceId: string;
  name: string;
  plat: LinkPlatform;
  /** Base64 Ed25519 identity public key. */
  idPub: string;
  /** Epoch ms of the last successful handshake. */
  lastSeen: number;
  /** Epoch ms of the last completed sync round, if any. */
  lastSync: number | null;
}

export async function listPinnedPeers(): Promise<PinnedPeer[]> {
  const raw = await getMetaValue(LINK_PEERS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (peer): peer is PinnedPeer =>
        typeof peer === 'object' &&
        peer !== null &&
        typeof (peer as PinnedPeer).deviceId === 'string' &&
        typeof (peer as PinnedPeer).idPub === 'string' &&
        typeof (peer as PinnedPeer).name === 'string',
    );
  } catch {
    return [];
  }
}

async function savePinnedPeers(peers: PinnedPeer[]): Promise<void> {
  await setMetaValue(LINK_PEERS_KEY, JSON.stringify(peers));
}

/** Pin (or refresh) a peer after a confirmed pairing or a
 *  verified reconnect. Keyed by deviceId; a re-pairing with
 *  the same identity updates name/platform in place. */
export async function pinPeer(peer: PinnedPeer): Promise<PinnedPeer[]> {
  const peers = await listPinnedPeers();
  const existing = peers.findIndex((p) => p.deviceId === peer.deviceId);
  if (existing >= 0) {
    peers[existing] = { ...peers[existing], ...peer, lastSync: peer.lastSync ?? peers[existing].lastSync };
  } else {
    peers.push(peer);
  }
  await savePinnedPeers(peers);
  return peers;
}

export async function touchPeer(
  deviceId: string,
  patch: { lastSeen?: number; lastSync?: number; name?: string },
): Promise<PinnedPeer[]> {
  const peers = await listPinnedPeers();
  const peer = peers.find((p) => p.deviceId === deviceId);
  if (peer) {
    Object.assign(peer, patch);
    await savePinnedPeers(peers);
  }
  return peers;
}

/** Unpair: delete the pin. Future sync stops; clips already
 *  on the other device stay there (the UI copy says so, and
 *  there is no server to enforce anything stronger). */
export async function unpairPeer(deviceId: string): Promise<PinnedPeer[]> {
  const peers = (await listPinnedPeers()).filter((p) => p.deviceId !== deviceId);
  await savePinnedPeers(peers);
  return peers;
}
