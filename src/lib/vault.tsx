import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';

import { biometricAvailable, biometricUnlock } from './biometrics';
import { markAllRoomRowsDirty } from './db';
import {
  deriveVaultKey,
  randomBytes,
  VAULT_KDF_ITERATIONS,
  VAULT_SALT_BYTES,
} from './protected-crypto';
import {
  adoptVaultParams,
  cacheVaultKey,
  getStoredVaultKey,
  getVaultParams,
  storeVaultKey,
  vaultKeyFingerprint,
  verifyKeyAgainstCheck,
} from './vault-store';

/**
 * The one gate for both Protected rooms (Dec 10, 2026).
 *
 * State machine: 'unconfigured' (no vault parameters on this
 * device — nothing set up, nothing synced in yet) → 'locked'
 * → 'unlocked'. Unlocking takes a biometric prompt when the
 * device offers one and a key is stored, or the vault
 * passphrase (which derives the key). Both rooms share the
 * one unlock; both relock together — on backgrounding, and
 * 60 seconds after the last activity inside a room (the
 * rooms call poke() on interaction).
 *
 * The derived key stays in SecureStore while locked: the
 * gate is an app-level lock, so background sync can seal and
 * open envelopes without a prompt. What the gate protects is
 * the UI — nothing protected renders, copies, or shares while
 * locked — and the passphrase is the only way to derive the
 * key on a NEW device.
 */

export type VaultStatus = 'loading' | 'unconfigured' | 'locked' | 'unlocked';

export const VAULT_RELOCK_SECONDS = 60;

interface VaultApi {
  status: VaultStatus;
  /** Seconds until the inactivity relock (0 when not unlocked). */
  secondsLeft: number;
  /** Whether a biometric prompt can be offered right now:
   *  hardware enrolled AND a derived key stored on this
   *  device. Hardware alone is not enough — before the PIN
   *  is set up there is no key for biometrics to unlock
   *  (Dec 10, 2026: the button showed, and failed, on
   *  vaults with no local key). */
  biometricsReady: boolean;
  /** Whether the device offers biometrics at all, key or
   *  not — lets the setup screen explain that biometrics
   *  unlock after the one-time PIN setup. */
  biometricsAvailable: boolean;
  unlockWithBiometrics: () => Promise<boolean>;
  /** Derive + verify a passphrase. `verifyAgainstEnvelope` is
   *  the fallback for a device whose vault arrived by sync
   *  (no local check value yet): the sync layer passes a
   *  predicate that tries the key against a real envelope. */
  unlockWithPassphrase: (
    passphrase: string,
    verifyAgainstEnvelope?: (key: Uint8Array) => Promise<boolean>,
  ) => Promise<boolean>;
  /** First setup: mint a salt, derive, store. */
  setupPassphrase: (passphrase: string) => Promise<void>;
  /** Rotate the passphrase: verifies the current one, then
   *  re-keys the vault. The caller must materialize sealed
   *  rows under the old key FIRST (materializeProtectedClips)
   *  — after rotation the old key is gone, and rows still
   *  sealed under it would be unreadable. Local plaintext
   *  rows are simply marked dirty and re-seal under the new
   *  key on the next push. */
  changePassphrase: (current: string, next: string) => Promise<boolean>;
  /** Learn the vault's parameters from a synced envelope. */
  adoptFromEnvelope: (salt: Uint8Array, iterations: number) => Promise<void>;
  lock: () => void;
  /** Room activity: pushes the relock deadline out. */
  poke: () => void;
}

const VaultContext = createContext<VaultApi | null>(null);

export function VaultProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<VaultStatus>('loading');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [biometricsReady, setBiometricsReady] = useState(false);
  const [biometricsAvailable, setBiometricsAvailable] = useState(false);
  const deadlineRef = useRef(0);

  const lock = useCallback(() => {
    deadlineRef.current = 0;
    setSecondsLeft(0);
    setStatus((current) => (current === 'unlocked' ? 'locked' : current));
  }, []);

  const beginSession = useCallback(() => {
    deadlineRef.current = Date.now() + VAULT_RELOCK_SECONDS * 1000;
    setSecondsLeft(VAULT_RELOCK_SECONDS);
    setStatus('unlocked');
  }, []);

  const refreshBiometrics = useCallback(async () => {
    const hardware = await biometricAvailable();
    setBiometricsAvailable(hardware);
    setBiometricsReady(hardware && (await getStoredVaultKey()) !== null);
  }, []);

  // Initial state: configured iff vault parameters exist.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const params = await getVaultParams();
      if (cancelled) return;
      setStatus(params ? 'locked' : 'unconfigured');
      await refreshBiometrics();
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshBiometrics]);

  // Relock on backgrounding — both rooms, every device. On
  // foregrounding, re-read the parameters: a pull may have
  // adopted the vault's salt from synced envelopes while the
  // app ran, flipping 'unconfigured' to 'locked' (never to
  // unlocked — foregrounding is not an unlock).
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') {
        lock();
      } else if (next === 'active') {
        void (async () => {
          const params = await getVaultParams();
          setStatus((current) =>
            current === 'unconfigured' && params ? 'locked' : current,
          );
        })();
      }
    });
    return () => subscription.remove();
  }, [lock]);

  // The inactivity countdown.
  useEffect(() => {
    if (status !== 'unlocked') return;
    const timer = setInterval(() => {
      const remaining = Math.ceil((deadlineRef.current - Date.now()) / 1000);
      if (remaining <= 0) {
        lock();
      } else {
        setSecondsLeft(remaining);
      }
    }, 500);
    return () => clearInterval(timer);
  }, [status, lock]);

  const poke = useCallback(() => {
    // A zero deadline means locked (or unconfigured) — activity
    // only counts inside an open session.
    if (deadlineRef.current === 0) return;
    deadlineRef.current = Date.now() + VAULT_RELOCK_SECONDS * 1000;
    setSecondsLeft(VAULT_RELOCK_SECONDS);
  }, []);

  const unlockWithBiometrics = useCallback(async (): Promise<boolean> => {
    const key = await getStoredVaultKey();
    if (!key) return false; // Nothing derived yet — passphrase first.
    const result = await biometricUnlock('Unlock your Protected rooms');
    if (result !== 'unlocked') return false;
    beginSession();
    return true;
  }, [beginSession]);

  const unlockWithPassphrase = useCallback(
    async (
      passphrase: string,
      verifyAgainstEnvelope?: (key: Uint8Array) => Promise<boolean>,
    ): Promise<boolean> => {
      const params = await getVaultParams();
      if (!params) return false;
      const key = await deriveVaultKey(passphrase, params.salt, params.iterations);
      const check = await verifyKeyAgainstCheck(key);
      if (check === 'mismatch') return false;
      if (check === 'no-check') {
        // The vault arrived by sync: only a real envelope can
        // vouch for the passphrase. On success, lay the local
        // check value down so later unlocks are local.
        if (!verifyAgainstEnvelope || !(await verifyAgainstEnvelope(key))) return false;
        await storeVaultKey(key, params.salt, params.iterations);
      } else {
        await cacheVaultKey(key);
      }
      beginSession();
      void refreshBiometrics();
      return true;
    },
    [beginSession, refreshBiometrics],
  );

  const setupPassphrase = useCallback(
    async (passphrase: string): Promise<void> => {
      const salt = randomBytes(VAULT_SALT_BYTES);
      const key = await deriveVaultKey(passphrase, salt, VAULT_KDF_ITERATIONS);
      await storeVaultKey(key, salt, VAULT_KDF_ITERATIONS);
      beginSession();
      void refreshBiometrics();
    },
    [beginSession, refreshBiometrics],
  );

  const changePassphrase = useCallback(
    async (current: string, next: string): Promise<boolean> => {
      const params = await getVaultParams();
      if (!params) return false;
      const currentKey = await deriveVaultKey(current, params.salt, params.iterations);
      const check = await verifyKeyAgainstCheck(currentKey);
      if (check === 'mismatch') return false;
      if (check === 'no-check') {
        const stored = await getStoredVaultKey();
        if (!stored || vaultKeyFingerprint(stored) !== vaultKeyFingerprint(currentKey)) {
          return false;
        }
      }
      const salt = randomBytes(VAULT_SALT_BYTES);
      const nextKey = await deriveVaultKey(next, salt, VAULT_KDF_ITERATIONS);
      await storeVaultKey(nextKey, salt, VAULT_KDF_ITERATIONS);
      // Every room row re-seals under the new key on its next
      // push (plaintext rows) — sealed rows were materialized
      // by the caller before rotation.
      await markAllRoomRowsDirty();
      beginSession();
      void refreshBiometrics();
      return true;
    },
    [beginSession, refreshBiometrics],
  );

  const adoptFromEnvelope = useCallback(
    async (salt: Uint8Array, iterations: number): Promise<void> => {
      await adoptVaultParams(salt, iterations);
      setStatus((current) => (current === 'unconfigured' ? 'locked' : current));
    },
    [],
  );

  const api = useMemo<VaultApi>(
    () => ({
      status,
      secondsLeft,
      biometricsReady,
      biometricsAvailable,
      unlockWithBiometrics,
      unlockWithPassphrase,
      setupPassphrase,
      changePassphrase,
      adoptFromEnvelope,
      lock,
      poke,
    }),
    [
      status,
      secondsLeft,
      biometricsReady,
      biometricsAvailable,
      biometricsAvailable,
      unlockWithBiometrics,
      unlockWithPassphrase,
      setupPassphrase,
      changePassphrase,
      adoptFromEnvelope,
      lock,
      poke,
    ],
  );

  return <VaultContext.Provider value={api}>{children}</VaultContext.Provider>;
}

export function useVault(): VaultApi {
  const vault = useContext(VaultContext);
  if (!vault) throw new Error('useVault outside VaultProvider');
  return vault;
}
