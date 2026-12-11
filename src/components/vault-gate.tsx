import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';

import { isValidPin, PassphraseInput, PIN_MIN_LENGTH } from '@/components/passphrase-input';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useVault } from '@/lib/vault';

/**
 * The one gate, shared by both Protected rooms (Dec 10, 2026):
 * what a room shows while the vault is locked (or not yet set
 * up). One unlock — biometric when the device offers it and a
 * key is stored, otherwise the vault passphrase — opens both
 * rooms for the session; they relock together (backgrounding
 * or 60 idle seconds, driven by the VaultProvider).
 *
 * `onUnlocked` fires after a successful unlock so the owner
 * can materialize sealed clips before the room renders them.
 *
 * The gate is a ScrollView, not a plain column (fix, Dec 10,
 * 2026): the setup form is tall — icon, title, the no-recovery
 * paragraph, two fields, the button — and it sits between the
 * Gallery's fixed header/search and the always-visible capture
 * bar. In a non-scrolling View the column overflowed the space
 * (worse once the keyboard opened for the passphrase fields)
 * and the lower elements painted over the capture bar and each
 * other instead of scrolling. Scrolling + persisted taps keep
 * every element in flow and reachable.
 */
export function VaultGate({
  roomName,
  onUnlocked,
  verifyPassphrase,
  presented = true,
}: {
  roomName: string;
  /** Whether the gate is actually presented — drawer
   *  committed open AND the Gallery (the Protected page)
   *  focused — as opposed to mounted behind a partial
   *  edge-tab pull or behind the Settings tab. The
   *  fingerprint auto-prompt and the default PIN entry
   *  wait for presentation: the unlock is only ever
   *  asked for on the Protected page itself. */
  presented?: boolean;
  onUnlocked?: () => Promise<void>;
  /** Passphrase verification for a vault that arrived by sync
   *  (no local check value yet): tries the derived key
   *  against a real sealed record. */
  verifyPassphrase?: (key: Uint8Array) => Promise<boolean>;
}) {
  const theme = useTheme();
  const vault = useVault();
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The locked page leads with the chosen default unlock
  // (Dec 10, 2026, at Femi's request): fingerprint
  // auto-prompts and the PIN field stays hidden until
  // tapped for; PIN reveals the entry by default. Either
  // way the entry mounts fresh on reveal and unmounts on
  // lock/close, so a typed PIN has nowhere to linger. It
  // also reveals itself when biometrics fails or is
  // cancelled, and shows by default when biometrics isn't
  // available at all (then it's the only way in).
  const [pinRevealed, setPinRevealed] = useState(false);

  // A typed passphrase never survives backgrounding: the gate
  // can stay mounted inside the drawer across an app switch,
  // and the field (revealed or not) must be empty on return.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        setPassphrase('');
        setConfirm('');
        setError(null);
        setPinRevealed(false);
      }
    });
    return () => subscription.remove();
  }, []);

  const finish = async () => {
    await onUnlocked?.();
  };

  // Guards the auto-prompt against a simultaneous manual
  // tap (and vice versa): one prompt at a time.
  const biometricBusyRef = useRef(false);
  const tryBiometrics = useCallback(async () => {
    if (biometricBusyRef.current) return;
    biometricBusyRef.current = true;
    setBusy(true);
    setError(null);
    const ok = await vault.unlockWithBiometrics();
    biometricBusyRef.current = false;
    setBusy(false);
    if (ok) {
      await finish();
    } else {
      // Biometrics failed or was cancelled: reveal the PIN
      // entry so the fallback is right there.
      setPinRevealed(true);
      setError(
        vault.biometricsReady
          ? 'Biometric unlock didn’t go through — use your vault PIN.'
          : 'Biometrics aren’t available here yet — use your vault PIN.',
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.biometricsReady, vault.unlockWithBiometrics, onUnlocked]);

  // Fingerprint is the default unlock (Dec 10, 2026, at
  // Femi's request; Settings → Privacy → Default unlock):
  // when the locked gate is presented — drawer committed
  // open on the focused Gallery, or a relock while it is
  // open there — the biometric
  // prompt fires on its own, once per presentation. A
  // cancel/failure does not loop: tryBiometrics reveals
  // the PIN entry and the manual button stays. The ref
  // resets when the presentation ends (drawer closed,
  // unlocked, backgrounded), so the next presentation
  // prompts again. It does NOT reset on 'inactive': the
  // biometric prompt itself can flip the app inactive,
  // and resetting then would re-fire after a cancel.
  const autoPromptedRef = useRef(false);
  const tryBiometricsRef = useRef(tryBiometrics);
  useEffect(() => {
    tryBiometricsRef.current = tryBiometrics;
  }, [tryBiometrics]);
  // Foregrounding with the drawer still open is a fresh
  // presentation (backgrounding relocked the vault), so
  // app-active is part of the trigger. 'inactive' is
  // ignored on purpose: the biometric prompt itself can
  // flip the app inactive, and treating that as a new
  // presentation would re-fire after a cancel.
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') setAppActive(false);
      else if (next === 'active') setAppActive(true);
    });
    return () => subscription.remove();
  }, []);
  const autoPromptWanted =
    presented &&
    appActive &&
    vault.status === 'locked' &&
    vault.defaultUnlock === 'fingerprint' &&
    vault.biometricsReady;
  // Latest wanted-state, read at timer fire time: the
  // effect cleanup normally clears the timer when
  // presentation ends, but a tab switch or backgrounding
  // inside the 350 ms settle window must never let the
  // prompt land off the Protected page.
  const autoPromptWantedRef = useRef(autoPromptWanted);
  useEffect(() => {
    autoPromptWantedRef.current = autoPromptWanted;
  }, [autoPromptWanted]);
  useEffect(() => {
    if (!autoPromptWanted) {
      autoPromptedRef.current = false;
      return;
    }
    if (autoPromptedRef.current) return;
    autoPromptedRef.current = true;
    // Let the drawer spring settle before the system
    // prompt lands on top of it.
    const timer = setTimeout(() => {
      if (!autoPromptWantedRef.current) {
        // Presentation ended during the settle window:
        // stay silent and let the next presentation ask.
        autoPromptedRef.current = false;
        return;
      }
      void tryBiometricsRef.current();
    }, 350);
    return () => clearTimeout(timer);
  }, [autoPromptWanted]);

  const setup = async () => {
    if (!isValidPin(passphrase)) {
      setPassphrase('');
      setConfirm('');
      setError(`Choose a PIN of at least ${PIN_MIN_LENGTH} numbers.`);
      return;
    }
    if (passphrase !== confirm) {
      setPassphrase('');
      setConfirm('');
      setError('The two entries don’t match.');
      return;
    }
    setBusy(true);
    setError(null);
    await vault.setupPassphrase(passphrase);
    setPassphrase('');
    setConfirm('');
    setBusy(false);
    await finish();
  };

  if (vault.status === 'loading') return null;

  if (vault.status === 'unconfigured') {
    return (
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.scroll}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.wrap}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}>
        <SymbolView
          name={{ ios: 'lock.shield', android: 'lock', web: 'lock' }}
          size={44}
          tintColor={theme.primary}
        />
        <ThemedText style={styles.title}>Set up your vault PIN</ThemedText>
        <ThemedText type="small" themeColor="textSecondary" style={styles.body}>
          {roomName} lives behind a vault PIN. This one-time setup is what creates the
          encryption key on this device — the PIN is never sent anywhere, and the same PIN
          unlocks your Protected rooms on your other devices.
          {vault.biometricsAvailable
            ? ' After this, biometrics unlock the rooms day to day; the PIN is only asked for on a new device or when biometrics can’t be used.'
            : ''}{' '}
          There is no recovery if you forget it.
        </ThemedText>
        <PassphraseInput
          value={passphrase}
          onChangeText={setPassphrase}
          placeholder={`PIN (at least ${PIN_MIN_LENGTH} numbers)`}
          pin
          style={styles.input}
          inputStyle={styles.inputText}
        />
        <PassphraseInput
          value={confirm}
          onChangeText={setConfirm}
          placeholder="Repeat the PIN"
          pin
          style={styles.input}
          inputStyle={styles.inputText}
          returnKeyType="done"
          onSubmitEditing={setup}
        />
        {error ? (
          <ThemedText type="small" style={{ color: theme.danger }}>
            {error}
          </ThemedText>
        ) : null}
        <Pressable
          onPress={setup}
          disabled={busy}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.primaryButton,
            { backgroundColor: theme.primary },
            (pressed || busy) && styles.pressed,
          ]}>
          <ThemedText style={[styles.primaryLabel, { color: theme.onPrimary }]}>
            Create vault PIN
          </ThemedText>
        </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={styles.scroll}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.wrap}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}>
      <SymbolView
        name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
        size={44}
        tintColor={theme.primary}
      />
      <ThemedText style={styles.title}>{roomName} is locked</ThemedText>
      <ThemedText type="small" themeColor="textSecondary" style={styles.body}>
        One unlock opens both Protected rooms — biometrics, or your vault PIN. They lock
        again when you leave the app or after a minute idle.
      </ThemedText>
      {vault.biometricsReady ? (
        <Pressable
          onPress={tryBiometrics}
          disabled={busy}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.primaryButton,
            { backgroundColor: theme.primary },
            (pressed || busy) && styles.pressed,
          ]}>
          <ThemedText style={[styles.primaryLabel, { color: theme.onPrimary }]}>
            Unlock with biometrics
          </ThemedText>
        </Pressable>
      ) : null}
      {error ? (
        <ThemedText type="small" style={{ color: theme.danger }}>
          {error}
        </ThemedText>
      ) : null}
      {presented &&
      (pinRevealed || !vault.biometricsReady || vault.defaultUnlock === 'pin') ? (
        <PinUnlockEntry onUnlocked={finish} verifyPassphrase={verifyPassphrase} />
      ) : presented && vault.biometricsReady ? (
        <Pressable
          onPress={() => setPinRevealed(true)}
          hitSlop={8}
          accessibilityRole="button">
          <ThemedText type="linkPrimary">Unlock with PIN instead</ThemedText>
        </Pressable>
      ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

/**
 * The PIN entry, mounted only while revealed on the locked
 * page. It owns the typed value, so hiding it — lock, drawer
 * close, backgrounding, room switch — unmounts the field
 * and the value with it; revealing it always starts empty
 * and masked. The legacy text-passphrase path lives in
 * here, not on the locked page: vaults created before the
 * PIN switch open with their old passphrase until it is
 * changed to a PIN in Settings, so nobody is locked out.
 */
function PinUnlockEntry({
  onUnlocked,
  verifyPassphrase,
}: {
  onUnlocked: () => Promise<void>;
  verifyPassphrase?: (key: Uint8Array) => Promise<boolean>;
}) {
  const theme = useTheme();
  const vault = useVault();
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [legacyEntry, setLegacyEntry] = useState(false);

  // A typed PIN never survives backgrounding.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        setPassphrase('');
        setError(null);
      }
    });
    return () => subscription.remove();
  }, []);

  const tryPassphrase = async () => {
    if (!passphrase) return;
    setBusy(true);
    setError(null);
    const result = await vault.unlockWithPassphrase(passphrase, verifyPassphrase);
    setBusy(false);
    // Success or failure, the typed PIN never sits in the
    // field afterwards.
    setPassphrase('');
    if (result === 'unlocked') {
      await onUnlocked();
    } else if (result === 'throttled') {
      setError('Too many tries — PIN entry is cooling down. Biometrics still works.');
    } else {
      setError(
        legacyEntry
          ? 'That passphrase doesn’t open this vault.'
          : 'That PIN doesn’t open this vault.',
      );
    }
  };

  return (
    <View style={styles.entryWrap}>
      <PassphraseInput
        value={passphrase}
        onChangeText={setPassphrase}
        placeholder={legacyEntry ? 'Vault passphrase' : 'Vault PIN'}
        pin={!legacyEntry}
        autoFocus
        style={styles.input}
        inputStyle={styles.inputText}
        returnKeyType="done"
        onSubmitEditing={tryPassphrase}
      />
      {vault.pinLockoutSecondsLeft > 0 ? (
        <ThemedText type="small" style={{ color: theme.danger }}>
          Too many tries — try again in {vault.pinLockoutSecondsLeft}s. Biometrics still
          works.
        </ThemedText>
      ) : error ? (
        <ThemedText type="small" style={{ color: theme.danger }}>
          {error}
        </ThemedText>
      ) : null}
      <Pressable
        onPress={tryPassphrase}
        disabled={busy || !passphrase || vault.pinLockoutSecondsLeft > 0}
        hitSlop={8}
        accessibilityRole="button">
        <ThemedText type="linkPrimary">
          {legacyEntry ? 'Unlock with passphrase' : 'Unlock with PIN'}
        </ThemedText>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          setLegacyEntry((legacy) => !legacy);
          setPassphrase('');
          setError(null);
        }}
        hitSlop={8}>
        <ThemedText type="small" themeColor="textSecondary">
          {legacyEntry ? 'Use a PIN instead' : 'Older text passphrase? Enter it instead'}
        </ThemedText>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  wrap: {
    alignItems: 'center',
    // Centred in the full-height drawer (Dec 10, 2026): the
    // gate was top-anchored with a 64pt pad, leaving the
    // lower half of the locked drawer as dead space. With
    // flexGrow the column centres when it fits and scrolls
    // when it doesn't (setup form, keyboard up).
    justifyContent: 'center',
    gap: Spacing.three,
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.four,
    paddingBottom: Spacing.five,
    flexGrow: 1,
  },
  title: { fontSize: 17, fontWeight: '800' },
  body: { textAlign: 'center', lineHeight: 19 },
  entryWrap: {
    alignSelf: 'stretch',
    alignItems: 'center',
    gap: Spacing.three,
  },
  input: {
    alignSelf: 'stretch',
    borderRadius: 12,
    paddingHorizontal: Spacing.three,
    paddingVertical: 11,
  },
  inputText: { fontSize: 15 },
  primaryButton: {
    alignSelf: 'stretch',
    borderRadius: 14,
    paddingVertical: 13,
    alignItems: 'center',
  },
  primaryLabel: { fontSize: 15, fontWeight: '800' },
  pressed: { opacity: 0.75 },
});
