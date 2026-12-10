import * as SecureStore from 'expo-secure-store';

import {
  getMetaValue,
  setMetaValue,
  VAULT_CHECK_KEY,
  VAULT_ITER_KEY,
  VAULT_PIN_FAILURES_KEY,
  VAULT_PIN_LOCKED_UNTIL_KEY,
  VAULT_SALT_KEY,
} from './db';
import {
  base64ToBytes,
  bytesToBase64,
  keyCheckHex,
  openVaultCheck,
  sealVaultCheck,
  VAULT_KDF_ITERATIONS,
} from './protected-crypto';

/**
 * The vault's on-device storage (Dec 10, 2026): where the
 * derived key and its parameters live between launches.
 *
 * - The derived KEY sits in SecureStore (the OS keystore),
 *   stored WITHOUT a biometric ACL: the app-level gate
 *   (biometric or passphrase, see vault.tsx) is what locks
 *   the rooms, and background sync must be able to seal and
 *   open envelopes without prompting the user mid-sync. The
 *   key never enters the sqlite store, a sync payload, or
 *   any log.
 * - The SALT + iteration count + a check value sit in the
 *   sqlite meta table (device-local, preserved across
 *   sign-out like the preferences): the check value is an
 *   encryption of a known constant under the key, so a typed
 *   passphrase can be verified on a fresh vault before any
 *   record exists. All three also travel inside every synced
 *   envelope, so a second device learns the salt from the
 *   records themselves and verifies the passphrase by opening
 *   one.
 */

const SECURE_KEY = 'clipkeep.vaultKey';

export interface VaultParams {
  salt: Uint8Array;
  iterations: number;
}

/** The vault parameters this device knows, or null when no
 *  vault has been set up or seen yet. */
export async function getVaultParams(): Promise<VaultParams | null> {
  const salt = await getMetaValue(VAULT_SALT_KEY);
  const iter = await getMetaValue(VAULT_ITER_KEY);
  if (!salt) return null;
  return {
    salt: base64ToBytes(salt),
    iterations: iter ? Number.parseInt(iter, 10) || VAULT_KDF_ITERATIONS : VAULT_KDF_ITERATIONS,
  };
}

/** Record vault parameters learned from a synced envelope
 *  (a device that has not set up its vault yet adopts the
 *  salt + iterations the envelopes carry, so the passphrase
 *  the user types derives the vault's key). First writer
 *  wins: an existing local setup is never overwritten. */
export async function adoptVaultParams(salt: Uint8Array, iterations: number): Promise<void> {
  const existing = await getMetaValue(VAULT_SALT_KEY);
  if (existing) return;
  await setMetaValue(VAULT_SALT_KEY, bytesToBase64(salt));
  await setMetaValue(VAULT_ITER_KEY, String(iterations));
}

/** Persist a freshly derived key: the key to SecureStore, the
 *  salt/iterations/check to meta. Used at setup and at
 *  passphrase change (after the store has been re-sealed). */
export async function storeVaultKey(
  key: Uint8Array,
  salt: Uint8Array,
  iterations: number,
): Promise<void> {
  await SecureStore.setItemAsync(SECURE_KEY, bytesToBase64(key));
  await setMetaValue(VAULT_SALT_KEY, bytesToBase64(salt));
  await setMetaValue(VAULT_ITER_KEY, String(iterations));
  const check = sealVaultCheck(key, salt, iterations);
  await setMetaValue(
    VAULT_CHECK_KEY,
    JSON.stringify({ nonce: check.nonce, ct: check.ct }),
  );
}

/** The stored derived key, or null when this device has not
 *  derived one yet (fresh setup, or a vault seen only through
 *  synced envelopes so far). */
export async function getStoredVaultKey(): Promise<Uint8Array | null> {
  const stored = await SecureStore.getItemAsync(SECURE_KEY);
  return stored ? base64ToBytes(stored) : null;
}

/** Cache a key derived at unlock time (passphrase entry on a
 *  device that had none stored) without touching the salt or
 *  check value. */
export async function cacheVaultKey(key: Uint8Array): Promise<void> {
  await SecureStore.setItemAsync(SECURE_KEY, bytesToBase64(key));
}

/** Verify a candidate key against this device's check value.
 *  Returns 'match' | 'mismatch' | 'no-check' (a vault adopted
 *  from envelopes has no check yet — the caller verifies by
 *  opening an envelope instead, then calls storeVaultKey via
 *  the setup path to lay the check down). */
export async function verifyKeyAgainstCheck(
  key: Uint8Array,
): Promise<'match' | 'mismatch' | 'no-check'> {
  const raw = await getMetaValue(VAULT_CHECK_KEY);
  if (!raw) return 'no-check';
  try {
    const check = JSON.parse(raw) as { nonce: string; ct: string };
    return openVaultCheck(key, check) ? 'match' : 'mismatch';
  } catch {
    return 'mismatch';
  }
}

/** The key's fingerprint for equality checks (never the key
 *  itself): two keys are the same vault key iff their check
 *  hashes agree. */
export function vaultKeyFingerprint(key: Uint8Array): string {
  return keyCheckHex(key);
}

/**
 * PIN attempt throttling (Dec 10, 2026): a 4-digit PIN has
 * only 10,000 values, so unlimited on-device attempts would
 * be brute-forceable despite the KDF cost. The first
 * PIN_FREE_ATTEMPTS failures are free (typos happen); after
 * that each failure locks PIN entry for a doubling delay —
 * 30s, 60s, 120s … capped at 15 minutes. The counters live
 * in device-local meta, preserved across sign-out and app
 * restarts, and reset on any successful unlock. Biometric
 * unlock is never throttled — it is the way back in while
 * the PIN is cooling down.
 */
export const PIN_FREE_ATTEMPTS = 5;
const PIN_LOCKOUT_BASE_SECONDS = 30;
const PIN_LOCKOUT_MAX_SECONDS = 900;

export interface PinThrottle {
  failures: number;
  /** Epoch ms until which PIN entry is locked out (0 = open). */
  lockedUntil: number;
}

export async function getPinThrottle(): Promise<PinThrottle> {
  const failures = Number.parseInt((await getMetaValue(VAULT_PIN_FAILURES_KEY)) ?? '', 10);
  const lockedUntil = Number.parseInt(
    (await getMetaValue(VAULT_PIN_LOCKED_UNTIL_KEY)) ?? '',
    10,
  );
  return {
    failures: Number.isFinite(failures) ? failures : 0,
    lockedUntil: Number.isFinite(lockedUntil) ? lockedUntil : 0,
  };
}

/** Record a failed PIN attempt; returns the new throttle state. */
export async function recordPinFailure(): Promise<PinThrottle> {
  const { failures } = await getPinThrottle();
  const next = failures + 1;
  let lockedUntil = 0;
  if (next > PIN_FREE_ATTEMPTS) {
    const delaySeconds = Math.min(
      PIN_LOCKOUT_BASE_SECONDS * 2 ** (next - PIN_FREE_ATTEMPTS - 1),
      PIN_LOCKOUT_MAX_SECONDS,
    );
    lockedUntil = Date.now() + delaySeconds * 1000;
  }
  await setMetaValue(VAULT_PIN_FAILURES_KEY, String(next));
  await setMetaValue(VAULT_PIN_LOCKED_UNTIL_KEY, String(lockedUntil));
  return { failures: next, lockedUntil };
}

export async function resetPinThrottle(): Promise<void> {
  await setMetaValue(VAULT_PIN_FAILURES_KEY, '0');
  await setMetaValue(VAULT_PIN_LOCKED_UNTIL_KEY, '0');
}
