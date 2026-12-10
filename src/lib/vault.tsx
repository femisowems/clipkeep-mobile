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
import {
  resolveDefaultUnlock,
  getProtectedAccess,
  getProtectedRooms,
  markAllRoomRowsDirty,
  setDefaultUnlock as storeDefaultUnlock,
  setProtectedAccess as storeProtectedAccess,
  setProtectedRooms as storeProtectedRooms,
  type DefaultUnlock,
  type ProtectedAccess,
  type ProtectedRooms,
} from './db';
import {
  deriveVaultKey,
  randomBytes,
  VAULT_KDF_ITERATIONS,
  VAULT_SALT_BYTES,
} from './protected-crypto';
import {
  adoptVaultParams,
  cacheVaultKey,
  getPinThrottle,
  getStoredVaultKey,
  getVaultParams,
  recordPinFailure,
  resetPinThrottle,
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

/** The countdown is only shown in the last seconds before
 *  relock (Femi, Dec 10, 2026: no timer while actively
 *  interacting with the Private strips). Interaction pokes
 *  the deadline back to VAULT_RELOCK_SECONDS, so during and
 *  just after any interaction the pill is hidden; it only
 *  appears once the room has been genuinely idle long
 *  enough to near relock. */
export const VAULT_COUNTDOWN_VISIBLE_SECONDS = 10;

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
  /** The user's default unlock (Settings → Privacy →
   *  Default unlock): 'fingerprint' auto-prompts when the
   *  locked gate is presented; 'pin' reveals the PIN entry
   *  by default. Device-local, survives sign-out. */
  defaultUnlock: DefaultUnlock;
  setDefaultUnlock: (choice: DefaultUnlock) => Promise<void>;
  /** How the rooms are reached from the Gallery (Settings →
   *  Privacy → Protected access): slim strip, edge tab,
   *  both, or neither. Lives here so a Settings change
   *  applies to the Gallery immediately. Device-local,
   *  survives sign-out. */
  protectedAccess: ProtectedAccess;
  setProtectedAccess: (choice: ProtectedAccess) => Promise<void>;
  /** Which Protected rooms exist on this device (Settings →
   *  Privacy → Protected rooms): both, Private only,
   *  Sensitive only, or none. A disabled room is hidden and
   *  takes no new clips; its clips stay sealed/synced and
   *  return untouched on re-enable. Device-local, survives
   *  sign-out. */
  protectedRooms: ProtectedRooms;
  setProtectedRooms: (choice: ProtectedRooms) => Promise<void>;
  unlockWithBiometrics: () => Promise<boolean>;
  /** Derive + verify a passphrase. `verifyAgainstEnvelope` is
   *  the fallback for a device whose vault arrived by sync
   *  (no local check value yet): the sync layer passes a
   *  predicate that tries the key against a real envelope. */
  unlockWithPassphrase: (
    passphrase: string,
    verifyAgainstEnvelope?: (key: Uint8Array) => Promise<boolean>,
  ) => Promise<'unlocked' | 'wrong' | 'throttled'>;
  /** Seconds until PIN entry unlocks after too many wrong
   *  attempts (0 when PIN entry is open). Biometrics is
   *  never throttled. */
  pinLockoutSecondsLeft: number;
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
  /** Hold auto-lock off while actively interacting with a
   *  Protected clip (Femi, Dec 10, 2026: no auto-lock while
   *  scrubbing/swiping/viewing full-screen, and never
   *  mid-gesture or mid-video-playback). Returns the
   *  release; holds nest by count. While any hold is live
   *  the idle deadline is paused at full; releasing the
   *  last hold restarts the full idle countdown, so relock
   *  only ever follows genuine idle. Manual lock and
   *  backgrounding still lock immediately. */
  holdAutoLock: () => () => void;
}

const VaultContext = createContext<VaultApi | null>(null);

export function VaultProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<VaultStatus>('loading');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [biometricsReady, setBiometricsReady] = useState(false);
  const [biometricsAvailable, setBiometricsAvailable] = useState(false);
  const [defaultUnlock, setDefaultUnlockState] = useState<DefaultUnlock>('fingerprint');
  const [protectedAccess, setProtectedAccessState] = useState<ProtectedAccess>('both');
  const [protectedRooms, setProtectedRoomsState] = useState<ProtectedRooms>('both');
  const [pinLockedUntil, setPinLockedUntil] = useState(0);
  const [pinLockoutSecondsLeft, setPinLockoutSecondsLeft] = useState(0);
  const deadlineRef = useRef(0);
  const autoLockHoldsRef = useRef(0);

  // Sets the lockout deadline and its countdown together, in
  // event/async paths only: a synchronous setState in the
  // countdown effect trips the hooks lint, and Date.now()
  // during render trips the purity rule. The effect below
  // only ticks.
  const applyPinLockedUntil = useCallback((until: number) => {
    setPinLockedUntil(until);
    setPinLockoutSecondsLeft(
      Math.max(0, Math.ceil((until - Date.now()) / 1000)),
    );
  }, []);

  const lock = useCallback(() => {
    deadlineRef.current = 0;
    autoLockHoldsRef.current = 0;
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
    return hardware;
  }, []);

  // Initial state: configured iff vault parameters exist.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const params = await getVaultParams();
      // Biometrics readiness resolves BEFORE the status, so
      // the locked gate never flashes the PIN entry and then
      // swaps in the biometrics button (Dec 10, 2026 audit).
      const hardware = await refreshBiometrics();
      // The default-unlock choice also resolves before the
      // status, so the gate's first presentation already
      // follows it (no PIN flash, no missed auto-prompt).
      // resolveDefaultUnlock runs the fingerprint-default
      // migration: a legacy non-explicit 'pin' flips to
      // fingerprint once biometrics exist (step 15).
      setDefaultUnlockState(await resolveDefaultUnlock(hardware));
      setProtectedAccessState(await getProtectedAccess());
      setProtectedRoomsState(await getProtectedRooms());
      const throttle = await getPinThrottle();
      if (cancelled) return;
      applyPinLockedUntil(throttle.lockedUntil);
      setStatus(params ? 'locked' : 'unconfigured');
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshBiometrics, applyPinLockedUntil]);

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
      // Actively interacting / video playing: the idle
      // deadline is paused at full — never relock
      // mid-gesture or mid-playback.
      if (autoLockHoldsRef.current > 0) {
        deadlineRef.current = Date.now() + VAULT_RELOCK_SECONDS * 1000;
        setSecondsLeft(VAULT_RELOCK_SECONDS);
        return;
      }
      const remaining = Math.ceil((deadlineRef.current - Date.now()) / 1000);
      if (remaining <= 0) {
        lock();
      } else {
        setSecondsLeft(remaining);
      }
    }, 500);
    return () => clearInterval(timer);
  }, [status, lock]);

  // PIN lockout countdown (throttling after wrong attempts).
  // applyPinLockedUntil sets the initial seconds-left; this
  // effect only ticks it down.
  useEffect(() => {
    if (pinLockedUntil <= Date.now()) return;
    const timer = setInterval(() => {
      const remaining = Math.max(
        0,
        Math.ceil((pinLockedUntil - Date.now()) / 1000),
      );
      setPinLockoutSecondsLeft(remaining);
      if (remaining <= 0) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [pinLockedUntil]);

  const poke = useCallback(() => {
    // A zero deadline means locked (or unconfigured) — activity
    // only counts inside an open session.
    if (deadlineRef.current === 0) return;
    deadlineRef.current = Date.now() + VAULT_RELOCK_SECONDS * 1000;
    setSecondsLeft(VAULT_RELOCK_SECONDS);
  }, []);

  const setDefaultUnlock = useCallback(async (choice: DefaultUnlock) => {
    setDefaultUnlockState(choice);
    await storeDefaultUnlock(choice);
  }, []);

  const setProtectedAccess = useCallback(async (choice: ProtectedAccess) => {
    setProtectedAccessState(choice);
    await storeProtectedAccess(choice);
  }, []);

  const setProtectedRooms = useCallback(async (choice: ProtectedRooms) => {
    setProtectedRoomsState(choice);
    await storeProtectedRooms(choice);
  }, []);

  const holdAutoLock = useCallback(() => {
    autoLockHoldsRef.current += 1;
    if (deadlineRef.current !== 0) {
      deadlineRef.current = Date.now() + VAULT_RELOCK_SECONDS * 1000;
      setSecondsLeft(VAULT_RELOCK_SECONDS);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      autoLockHoldsRef.current = Math.max(0, autoLockHoldsRef.current - 1);
      // Last hold released: genuine idle starts now, with
      // the full countdown — interaction never leaves the
      // vault seconds from relocking.
      if (autoLockHoldsRef.current === 0 && deadlineRef.current !== 0) {
        deadlineRef.current = Date.now() + VAULT_RELOCK_SECONDS * 1000;
        setSecondsLeft(VAULT_RELOCK_SECONDS);
      }
    };
  }, []);

  const unlockWithBiometrics = useCallback(async (): Promise<boolean> => {
    const key = await getStoredVaultKey();
    if (!key) return false; // Nothing derived yet — passphrase first.
    const result = await biometricUnlock('Unlock your Protected rooms');
    if (result !== 'unlocked') return false;
    await resetPinThrottle();
    applyPinLockedUntil(0);
    beginSession();
    return true;
  }, [beginSession, applyPinLockedUntil]);

  const unlockWithPassphrase = useCallback(
    async (
      passphrase: string,
      verifyAgainstEnvelope?: (key: Uint8Array) => Promise<boolean>,
    ): Promise<'unlocked' | 'wrong' | 'throttled'> => {
      const params = await getVaultParams();
      if (!params) return 'wrong';
      // Throttled: don't even derive — a locked-out attempt
      // must not become a timing oracle, and the delay is
      // the point.
      const throttle = await getPinThrottle();
      if (throttle.lockedUntil > Date.now()) {
        applyPinLockedUntil(throttle.lockedUntil);
        return 'throttled';
      }
      const key = await deriveVaultKey(passphrase, params.salt, params.iterations);
      const check = await verifyKeyAgainstCheck(key);
      if (check === 'mismatch') {
        applyPinLockedUntil((await recordPinFailure()).lockedUntil);
        return 'wrong';
      }
      if (check === 'no-check') {
        // The vault arrived by sync: only a real envelope can
        // vouch for the passphrase. On success, lay the local
        // check value down so later unlocks are local.
        if (!verifyAgainstEnvelope || !(await verifyAgainstEnvelope(key))) {
          applyPinLockedUntil((await recordPinFailure()).lockedUntil);
          return 'wrong';
        }
        await storeVaultKey(key, params.salt, params.iterations);
      } else {
        await cacheVaultKey(key);
      }
      await resetPinThrottle();
      applyPinLockedUntil(0);
      beginSession();
      void refreshBiometrics();
      return 'unlocked';
    },
    [beginSession, refreshBiometrics, applyPinLockedUntil],
  );

  const setupPassphrase = useCallback(
    async (passphrase: string): Promise<void> => {
      const salt = randomBytes(VAULT_SALT_BYTES);
      const key = await deriveVaultKey(passphrase, salt, VAULT_KDF_ITERATIONS);
      await storeVaultKey(key, salt, VAULT_KDF_ITERATIONS);
      await resetPinThrottle();
      applyPinLockedUntil(0);
      beginSession();
      void refreshBiometrics();
    },
    [beginSession, refreshBiometrics, applyPinLockedUntil],
  );

  const changePassphrase = useCallback(
    async (current: string, next: string): Promise<boolean> => {
      const params = await getVaultParams();
      if (!params) return false;
      // The Settings current-PIN check is the same oracle as
      // the gate, so it shares the throttle.
      const throttle = await getPinThrottle();
      if (throttle.lockedUntil > Date.now()) {
        applyPinLockedUntil(throttle.lockedUntil);
        return false;
      }
      const currentKey = await deriveVaultKey(current, params.salt, params.iterations);
      const check = await verifyKeyAgainstCheck(currentKey);
      if (check === 'mismatch') {
        applyPinLockedUntil((await recordPinFailure()).lockedUntil);
        return false;
      }
      if (check === 'no-check') {
        const stored = await getStoredVaultKey();
        if (!stored || vaultKeyFingerprint(stored) !== vaultKeyFingerprint(currentKey)) {
          applyPinLockedUntil((await recordPinFailure()).lockedUntil);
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
      await resetPinThrottle();
      applyPinLockedUntil(0);
      beginSession();
      void refreshBiometrics();
      return true;
    },
    [beginSession, refreshBiometrics, applyPinLockedUntil],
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
      defaultUnlock,
      setDefaultUnlock,
      protectedAccess,
      setProtectedAccess,
      protectedRooms,
      setProtectedRooms,
      pinLockoutSecondsLeft,
      unlockWithBiometrics,
      unlockWithPassphrase,
      setupPassphrase,
      changePassphrase,
      adoptFromEnvelope,
      lock,
      poke,
      holdAutoLock,
    }),
    [
      status,
      secondsLeft,
      biometricsReady,
      biometricsAvailable,
      defaultUnlock,
      setDefaultUnlock,
      protectedAccess,
      setProtectedAccess,
      protectedRooms,
      setProtectedRooms,
      pinLockoutSecondsLeft,
      unlockWithBiometrics,
      unlockWithPassphrase,
      setupPassphrase,
      changePassphrase,
      adoptFromEnvelope,
      lock,
      poke,
      holdAutoLock,
    ],
  );

  return <VaultContext.Provider value={api}>{children}</VaultContext.Provider>;
}

export function useVault(): VaultApi {
  const vault = useContext(VaultContext);
  if (!vault) throw new Error('useVault outside VaultProvider');
  return vault;
}
