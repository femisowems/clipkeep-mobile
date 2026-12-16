import Constants from 'expo-constants';
import { router } from 'expo-router';
import * as Updates from 'expo-updates';
import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { LinkedDevicesSection } from '@/components/linked-devices';
import { isValidPin, PassphraseInput, PIN_MIN_LENGTH } from '@/components/passphrase-input';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Fonts, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { protectedBlobTransfer, pullAll, pushPending } from '@/lib/api';
import {
  clearAllHistory,
  countClips,
  countPendingPush,
  enforceHistoryLimit,
  getExcludeCredentials,
  getHistoryLimit,
  getLastRev,
  getSkipDuplicates,
  getSnippetName,
  getSummaryCardStyle,
  getSyncEnabled,
  getWifiOnlySync,
  setExcludeCredentials,
  setHistoryLimit,
  setSkipDuplicates,
  setSnippetName,
  setSummaryCardStyle,
  setSyncEnabled,
  setWifiOnlySync,
  type SummaryCardStyle,
} from '@/lib/db';
import { materializeProtectedClips } from '@/lib/protected-sync';
import { useSession } from '@/lib/session';
import { useVault } from '@/lib/vault';
import { getStoredVaultKey } from '@/lib/vault-store';

/**
 * Which build is actually running. The app version only changes
 * with a full store/EAS build; over-the-air updates keep the
 * version and change the update id + date instead — so the update
 * line is the proof an OTA arrived. Both describe the running
 * bundle, which only changes on relaunch, so module scope is fine.
 */
const APP_VERSION = Constants.expoConfig?.version ?? '—';
const UPDATE_LINE = ((): string => {
  if (Updates.isEmbeddedLaunch || !Updates.updateId) {
    return 'Built-in bundle — no over-the-air update applied yet.';
  }
  const d = Updates.createdAt;
  const when = d
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    : '';
  return `Update ${Updates.updateId.slice(0, 8)}${when ? ` · ${when}` : ''}`;
})();

const HISTORY_LIMIT_OPTIONS: { label: string; value: number }[] = [
  { label: 'Forever', value: 0 },
  { label: '1000', value: 1000 },
  { label: '500', value: 500 },
  { label: '100', value: 100 },
];

/**
 * Settings (Design C grouped cards): the account header with
 * avatar and Signed-in badge, the SYNC card (master toggle +
 * Sync now), the CAPTURE card (share-sheet status, duplicate
 * skipping), the PRIVACY card (sensitive clips, password
 * exclusion), the HISTORY card (limit + clear), the SNIPPETS
 * card ({myName} for fill-ins), the APPEARANCE card (summary
 * cards coloured or transparent), and the ABOUT card. Every row
 * here controls real behaviour — the toggles persist to the
 * meta store and the capture/sync paths read them.
 */
export default function SettingsScreen() {
  const { email, signOut, deleteAccount, tokens } = useSession();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [clipCount, setClipCount] = useState<number | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [lastRev, setLastRev] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [snippetName, setSnippetNameState] = useState('');
  const [syncEnabled, setSyncEnabledState] = useState(true);
  const [wifiOnly, setWifiOnlyState] = useState(false);
  const [skipDuplicates, setSkipDuplicatesState] = useState(true);
  const [excludeCredentials, setExcludeCredentialsState] = useState(false);
  // The vault (Protected rooms): status comes from the
  // VaultProvider; the change-passphrase form is local state.
  const vault = useVault();
  const [changingPass, setChangingPass] = useState(false);
  const [currentPass, setCurrentPass] = useState('');
  const [newPass, setNewPass] = useState('');

  // Typed vault PINs never survive backgrounding (the
  // Settings tab stays mounted): the change form is empty
  // on return, revealed or not.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        setCurrentPass('');
        setNewPass('');
      }
    });
    return () => subscription.remove();
  }, []);
  const [vaultNote, setVaultNote] = useState<string | null>(null);
  const [historyLimit, setHistoryLimitState] = useState(0);
  const [summaryCardStyle, setSummaryCardStyleState] =
    useState<SummaryCardStyle>('coloured');
  const [deleting, setDeleting] = useState(false);
  const [accountNote, setAccountNote] = useState<string | null>(null);
  const [historyNote, setHistoryNote] = useState<string | null>(null);
  const [accessMenuOpen, setAccessMenuOpen] = useState(false);
  const [roomsMenuOpen, setRoomsMenuOpen] = useState(false);

  const reloadStats = useCallback(async () => {
    const [count, rev, pending] = await Promise.all([countClips(), getLastRev(), countPendingPush()]);
    setClipCount(count);
    setLastRev(rev);
    setPendingCount(pending);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [count, rev, pending, name, sync, wifi, skip, exclude, limit, cardStyle] =
        await Promise.all([
          countClips(),
          getLastRev(),
          countPendingPush(),
          getSnippetName(),
          getSyncEnabled(),
          getWifiOnlySync(),
          getSkipDuplicates(),
          getExcludeCredentials(),
          getHistoryLimit(),
          getSummaryCardStyle(),
        ]);
      if (cancelled) return;
      setClipCount(count);
      setLastRev(rev);
      setPendingCount(pending);
      setSnippetNameState(name);
      setSyncEnabledState(sync);
      setWifiOnlyState(wifi);
      setSkipDuplicatesState(skip);
      setExcludeCredentialsState(exclude);
      setHistoryLimitState(limit);
      setSummaryCardStyleState(cardStyle);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const saveSnippetName = () => {
    void setSnippetName(snippetName.trim());
  };

  const applyPassphraseChange = async () => {
    if (!isValidPin(newPass)) {
      setCurrentPass('');
      setNewPass('');
      setVaultNote(`Choose a new PIN of at least ${PIN_MIN_LENGTH} numbers.`);
      return;
    }
    // Rotation destroys the old key, so anything still sealed
    // under it is opened FIRST (with the key this device
    // holds). A row that can't be opened blocks the change —
    // rotating anyway would orphan it.
    const heldKey = await getStoredVaultKey();
    if (heldKey) {
      // Rotation must open everything sealed under the old
      // key, large Private media included — the download is
      // forced past the Wi-Fi-only gate, as this is an
      // explicit action the user is standing in front of.
      const opened = await materializeProtectedClips(heldKey, protectedBlobTransfer(tokens), {
        forceMediaDownload: true,
      });
      if (opened.failed > 0 || opened.deferred > 0) {
        setCurrentPass('');
        setNewPass('');
        setVaultNote(
          'Some protected clips couldn’t be opened with the current key, so the PIN wasn’t changed — unlock the rooms once, then try again.',
        );
        return;
      }
    }
    const ok = await vault.changePassphrase(currentPass, newPass);
    if (ok) {
      setCurrentPass('');
      setNewPass('');
      setChangingPass(false);
      setVaultNote(
        'PIN changed. Your protected clips re-seal under the new key as they sync — large Private videos and documents re-upload, so that can take a while. Use the new PIN on your other devices.',
      );
      void syncNow();
    } else {
      setCurrentPass('');
      setNewPass('');
      setVaultNote('The current PIN/passphrase didn’t check out — nothing was changed.');
    }
  };

  const syncNow = async () => {
    // Read the stored preference, not the toggle's state: the
    // turn-sync-on handler calls this in the same tick it flips
    // the toggle, before the new state has rendered.
    if (!(await getSyncEnabled())) {
      setNote('Sync is off — turn on “Sync with ClipKeep Cloud” above to sync.');
      return;
    }
    setSyncing(true);
    setNote(null);
    try {
      // An explicit tap overrides the Wi-Fi-only gate.
      const push = await pushPending(tokens, {
        force: true,
        onProgress: (progress) => {
          if (progress.bytesTotal > 0) {
            const percent = Math.min(
              100,
              Math.floor((progress.bytesDone / progress.bytesTotal) * 100),
            );
            setNote(
              `${progress.phase === 'sealing' ? 'Encrypting' : 'Uploading encrypted'} ${progress.name ?? 'Private clip'} — ${percent}%`,
            );
          }
        },
      });
      const changed = await pullAll(tokens);
      await reloadStats();
      const parts: string[] = [];
      if (push.pushed > 0) parts.push(`${push.pushed} sent up`);
      if (changed > 0) parts.push(`${changed} update${changed === 1 ? '' : 's'} applied`);
      if (push.failed > 0) parts.push(`${push.failed} item${push.failed === 1 ? '' : 's'} couldn't sync`);
      setNote(
        parts.length > 0
          ? `${push.pushed > 0 || changed > 0 ? 'Synced — ' : ''}${parts.join(', ')}.`
          : 'Already up to date.',
      );
    } catch {
      setNote('Sync failed. Check your connection and try again.');
    } finally {
      setSyncing(false);
    }
  };

  const applySyncEnabled = async (value: boolean) => {
    setSyncEnabledState(value);
    await setSyncEnabled(value);
    if (value) {
      // Turning sync back on drains whatever queued up locally.
      void syncNow();
    } else {
      setNote('Sync is off. New clips stay on this phone until you turn it back on.');
    }
  };

  const applyHistoryLimit = async (value: number) => {
    setHistoryLimitState(value);
    await setHistoryLimit(value);
    if (value > 0) {
      const trimmed = await enforceHistoryLimit(value);
      if (trimmed > 0) {
        // Best effort: the tombstones ride the next sync pass
        // if this one can't run (offline, sync off).
        try {
          await pushPending(tokens);
        } catch {
          // Queued as dirty tombstones; nothing to report.
        }
        await reloadStats();
        setHistoryNote(
          `History trimmed — ${trimmed} oldest unpinned clip${trimmed === 1 ? '' : 's'} removed.`,
        );
        return;
      }
    }
    setHistoryNote(null);
  };

  const confirmSignOut = () => {
    Alert.alert(
      'Sign out?',
      'Your clips stay in the cloud. The local copies on this phone are removed.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Sign out', style: 'destructive', onPress: () => signOut() },
      ],
    );
  };

  const runDeleteAccount = async () => {
    setDeleting(true);
    setAccountNote(null);
    try {
      await deleteAccount();
      // The session drops to signed-out; this screen unmounts.
    } catch {
      setDeleting(false);
      setAccountNote("Couldn't delete your account. Check your connection and try again.");
    }
  };

  const confirmDeleteAccount = () => {
    Alert.alert(
      'Delete account?',
      'This permanently deletes your ClipKeep account and every clip in the cloud — on your Mac and your other devices too. It cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Continue',
          style: 'destructive',
          onPress: () => {
            Alert.alert(
              'Are you absolutely sure?',
              'Your account and its whole cloud library will be deleted now. There is no undo.',
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete my account',
                  style: 'destructive',
                  onPress: () => void runDeleteAccount(),
                },
              ],
            );
          },
        },
      ],
    );
  };

  const runClearHistory = async () => {
    setHistoryNote(null);
    try {
      const cleared = await clearAllHistory();
      try {
        await pushPending(tokens);
      } catch {
        // The tombstones stay dirty and push on the next pass.
      }
      await reloadStats();
      setHistoryNote(
        cleared > 0
          ? `Cleared ${cleared} clip${cleared === 1 ? '' : 's'}. The deletions sync to your other devices.`
          : 'Nothing to clear.',
      );
    } catch {
      setHistoryNote("Couldn't clear your history. Try again.");
    }
  };

  const confirmClearHistory = () => {
    Alert.alert(
      'Clear history?',
      'This deletes every clip in your history — including pinned clips and snippets — on this phone and, once it syncs, on all your devices.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Continue',
          style: 'destructive',
          onPress: () => {
            Alert.alert('Are you absolutely sure?', 'There is no undo.', [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Clear history',
                style: 'destructive',
                onPress: () => void runClearHistory(),
              },
            ]);
          },
        },
      ],
    );
  };

  const initial = (email ?? '').trim().charAt(0).toUpperCase() || '?';
  const statusLine =
    `${clipCount === null ? '…' : `${clipCount} clip${clipCount === 1 ? '' : 's'}`}` +
    `${lastRev !== null && lastRev > 0 ? ` · sync position ${lastRev}` : ''}` +
    `${pendingCount > 0 ? ` · ${pendingCount} waiting to sync` : ''}`;

  return (
    <ThemedView style={styles.container}>
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <ScrollView contentContainerStyle={styles.content}>
          <ThemedText type="title">Settings</ThemedText>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              ACCOUNT
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <View style={styles.accountRow}>
                <View style={[styles.avatar, { backgroundColor: theme.primary }]}>
                  <ThemedText style={[styles.avatarLetter, { color: theme.onPrimary }]}>
                    {initial}
                  </ThemedText>
                </View>
                <View style={styles.cardText}>
                  <ThemedText style={styles.rowTitle} numberOfLines={1}>
                    {email ?? ''}
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Same account as ClipKeep on your Mac.
                  </ThemedText>
                </View>
                <View style={[styles.badge, { backgroundColor: theme.badgeBg }]}>
                  <ThemedText style={[styles.badgeText, { color: theme.badgeText }]}>
                    SIGNED IN
                  </ThemedText>
                </View>
              </View>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <Pressable
                onPress={confirmSignOut}
                style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}>
                <View style={styles.cardText}>
                  <ThemedText style={[styles.rowTitle, { color: theme.danger }]}>
                    Sign out
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Sync pauses on this device until you sign back in
                  </ThemedText>
                </View>
                <ThemedText type="subtitle" themeColor="textSecondary">
                  ›
                </ThemedText>
              </Pressable>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <Pressable
                onPress={confirmDeleteAccount}
                disabled={deleting}
                style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}>
                <View style={styles.cardText}>
                  <ThemedText style={[styles.rowTitle, { color: theme.danger }]}>
                    Delete account
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Permanently deletes your account and cloud library
                  </ThemedText>
                </View>
                {deleting ? (
                  <ActivityIndicator color={theme.danger} />
                ) : (
                  <ThemedText type="subtitle" themeColor="textSecondary">
                    ›
                  </ThemedText>
                )}
              </Pressable>
              {accountNote ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  <ThemedText type="small" style={styles.noteText}>
                    {accountNote}
                  </ThemedText>
                </>
              ) : null}
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              SYNC
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <ToggleRow
                title="Sync with ClipKeep Cloud"
                sub="Off: captures and changes stay on this phone only"
                value={syncEnabled}
                onValueChange={(value) => void applySyncEnabled(value)}
              />
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <Pressable
                onPress={syncNow}
                disabled={syncing}
                style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}>
                <View style={styles.cardText}>
                  <ThemedText style={styles.rowTitle}>Sync now</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    {statusLine}
                  </ThemedText>
                </View>
                {syncing ? (
                  <ActivityIndicator color={theme.primary} />
                ) : (
                  <ThemedText type="subtitle" themeColor="textSecondary">
                    ›
                  </ThemedText>
                )}
              </Pressable>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <ToggleRow
                title="Sync on Wi-Fi only"
                sub="Image, video and document uploads wait for Wi-Fi; text syncs on any connection. Tapping Sync now always syncs"
                value={wifiOnly}
                onValueChange={(value) => {
                  setWifiOnlyState(value);
                  void setWifiOnlySync(value);
                }}
              />
              {note ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  <ThemedText type="small" style={styles.noteText}>
                    {note}
                  </ThemedText>
                </>
              ) : null}
            </ThemedView>
          </View>

          <LinkedDevicesSection />

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              CAPTURE
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <View style={styles.cardRow}>
                <View style={styles.cardText}>
                  <ThemedText style={styles.rowTitle}>Share to ClipKeep</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Save from any app via the share sheet
                  </ThemedText>
                </View>
                <ThemedText type="smallBold" themeColor="textSecondary">
                  {Platform.OS === 'android' ? 'On · via the share sheet' : 'Android only'}
                </ThemedText>
              </View>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <ToggleRow
                title="Skip duplicates"
                sub="Don't save a clip identical to your newest one"
                value={skipDuplicates}
                onValueChange={(value) => {
                  setSkipDuplicatesState(value);
                  void setSkipDuplicates(value);
                }}
              />
              {Platform.OS === 'android' ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  <View style={styles.cardRow}>
                    <View style={styles.cardText}>
                      <ThemedText style={styles.rowTitle}>Quick Settings tile</ThemedText>
                      <ThemedText type="small" themeColor="textSecondary">
                        A “Save to ClipKeep” tile for your Quick Settings panel — tap it and
                        ClipKeep opens and saves the current clipboard. Add it from the
                        edit (pencil) view of the panel
                      </ThemedText>
                    </View>
                    <ThemedText type="smallBold" themeColor="textSecondary">
                      Android
                    </ThemedText>
                  </View>
                </>
              ) : null}
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              PRIVACY
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <View style={styles.cardText}>
                <ThemedText style={styles.rowTitle}>Protected rooms vault</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {vault.status === 'unconfigured'
                    ? 'Not set up yet — tap Open Protected below to create your vault PIN. That one-time PIN setup creates the encryption key; biometrics unlock the rooms after it. Detected secrets are kept in the Sensitive room either way; they sync encrypted once the vault exists.'
                    : vault.status === 'unlocked'
                      ? 'Unlocked right now. Sensitive and Private clips sync encrypted under your vault key — the cloud only ever holds ciphertext.'
                      : 'Locked. Sensitive and Private clips sync encrypted under your vault key — the cloud only ever holds ciphertext.'}
                </ThemedText>
              </View>
              {vault.status !== 'unconfigured' ? (
                <>
                  {changingPass ? (
                    <View style={styles.vaultForm}>
                      <PassphraseInput
                        value={currentPass}
                        onChangeText={setCurrentPass}
                        placeholder="Current PIN or passphrase"
                        style={styles.vaultInput}
                        inputStyle={styles.vaultInputText}
                      />
                      <PassphraseInput
                        value={newPass}
                        onChangeText={setNewPass}
                        placeholder={`New PIN (at least ${PIN_MIN_LENGTH} numbers)`}
                        pin
                        style={styles.vaultInput}
                        inputStyle={styles.vaultInputText}
                        returnKeyType="done"
                        onSubmitEditing={() => void applyPassphraseChange()}
                      />
                      <View style={styles.vaultFormRow}>
                        <Pressable onPress={() => void applyPassphraseChange()} hitSlop={8}>
                          <ThemedText type="linkPrimary">Change PIN</ThemedText>
                        </Pressable>
                        <Pressable
                          onPress={() => {
                            setChangingPass(false);
                            setCurrentPass('');
                            setNewPass('');
                          }}
                          hitSlop={8}>
                          <ThemedText type="small" themeColor="textSecondary">
                            Cancel
                          </ThemedText>
                        </Pressable>
                      </View>
                    </View>
                  ) : (
                    <Pressable onPress={() => setChangingPass(true)} hitSlop={8}>
                      <ThemedText type="linkPrimary">Change vault PIN</ThemedText>
                    </Pressable>
                  )}
                  {vaultNote ? (
                    <ThemedText type="small" themeColor="textSecondary">
                      {vaultNote}
                    </ThemedText>
                  ) : null}
                </>
              ) : null}
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <View style={styles.cardText}>
                <ThemedText style={styles.rowTitle}>Default unlock</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {vault.biometricsReady
                    ? 'How the Protected rooms ask first. Fingerprint prompts as soon as the locked rooms open; Vault PIN shows the PIN entry first. The other way in stays on the locked page either way.'
                    : vault.status === 'unconfigured'
                      ? 'Fingerprint becomes available after the one-time vault PIN setup — that setup creates the key biometrics unlock. Until then the PIN entry is the way in.'
                      : vault.biometricsAvailable
                        ? 'Fingerprint needs the vault key on this device first — unlock once with your PIN and it becomes available. Until then the PIN entry is the way in.'
                        : 'Fingerprint isn’t available on this device or build yet, so the PIN entry is the way in. Your choice applies once biometrics can be offered.'}
                </ThemedText>
              </View>
              <View style={styles.chipRow}>
                {(
                  [
                    { label: 'Fingerprint', value: 'fingerprint' },
                    { label: 'Vault PIN', value: 'pin' },
                  ] as const
                ).map((option) => {
                  const selected = vault.defaultUnlock === option.value;
                  const disabled =
                    option.value === 'fingerprint' && !vault.biometricsReady;
                  return (
                    <Pressable
                      key={option.value}
                      disabled={disabled}
                      onPress={() => void vault.setDefaultUnlock(option.value)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected, disabled }}
                      style={[
                        styles.chip,
                        { borderColor: theme.border },
                        selected && {
                          backgroundColor: theme.primary,
                          borderColor: theme.primary,
                        },
                        disabled && styles.pressed,
                      ]}>
                      <ThemedText
                        type="smallBold"
                        style={selected ? { color: theme.onPrimary } : undefined}>
                        {option.label}
                      </ThemedText>
                    </Pressable>
                  );
                })}
              </View>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <View style={styles.cardText}>
                <ThemedText style={styles.rowTitle}>Protected rooms</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  Which rooms exist on this phone. A room that’s off is
                  hidden and takes no new clips — its clips stay sealed and
                  synced, untouched, and come back when you turn it on
                  again. Detected secrets go to Sensitive; with Sensitive
                  off they go to Private instead, and with both off they
                  aren’t saved. Private saves need Private on (text can
                  land in Sensitive).
                </ThemedText>
              </View>
              {(() => {
                const options = [
                  {
                    label: 'Both',
                    value: 'both',
                    sub: 'Sensitive and Private rooms',
                  },
                  {
                    label: 'Private only',
                    value: 'private',
                    sub: 'No Sensitive room — detected secrets go to Private',
                  },
                  {
                    label: 'Sensitive only',
                    value: 'sensitive',
                    sub: 'No Private room — private media saves are refused',
                  },
                  {
                    label: 'None',
                    value: 'none',
                    sub: 'No Protected rooms or doors on this phone',
                  },
                ] as const;
                const current =
                  options.find((o) => o.value === vault.protectedRooms) ??
                  options[0];
                return (
                  <>
                    <Pressable
                      onPress={() => setRoomsMenuOpen(true)}
                      accessibilityRole="button"
                      accessibilityLabel={`Protected rooms, currently ${current.label}`}
                      accessibilityHint="Opens the room choices"
                      style={({ pressed }) => [
                        styles.dropdown,
                        { borderColor: theme.border },
                        pressed && styles.pressed,
                      ]}>
                      <ThemedText type="smallBold" style={styles.cardText}>
                        {current.label}
                      </ThemedText>
                      <ThemedText
                        type="subtitle"
                        themeColor="textSecondary"
                        style={styles.dropdownChevron}>
                        ›
                      </ThemedText>
                    </Pressable>
                    <Modal
                      visible={roomsMenuOpen}
                      transparent
                      animationType="slide"
                      onRequestClose={() => setRoomsMenuOpen(false)}>
                      <View style={styles.sheetRoot}>
                        <Pressable
                          style={styles.sheetBackdrop}
                          onPress={() => setRoomsMenuOpen(false)}
                          accessibilityRole="button"
                          accessibilityLabel="Close Protected rooms choices"
                        />
                        <View
                          accessibilityViewIsModal
                          accessibilityLabel="Protected rooms choices"
                          style={[
                            styles.sheet,
                            {
                              backgroundColor: theme.surface,
                              borderTopColor: theme.border,
                              paddingBottom: insets.bottom + Spacing.three,
                            },
                          ]}>
                          <ThemedText style={styles.rowTitle}>
                            Protected rooms
                          </ThemedText>
                          {options.map((option) => {
                            const selected =
                              vault.protectedRooms === option.value;
                            return (
                              <Pressable
                                key={option.value}
                                onPress={() => {
                                  void vault.setProtectedRooms(option.value);
                                  setRoomsMenuOpen(false);
                                }}
                                accessibilityRole="radio"
                                accessibilityState={{ selected }}
                                accessibilityLabel={`${option.label}. ${option.sub}`}
                                style={({ pressed }) => [
                                  styles.sheetOption,
                                  pressed && styles.pressed,
                                ]}>
                                <View style={styles.cardText}>
                                  <ThemedText type="smallBold">
                                    {option.label}
                                  </ThemedText>
                                  <ThemedText
                                    type="small"
                                    themeColor="textSecondary">
                                    {option.sub}
                                  </ThemedText>
                                </View>
                                {selected ? (
                                  <ThemedText
                                    type="subtitle"
                                    style={{ color: theme.primary }}>
                                    ✓
                                  </ThemedText>
                                ) : null}
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    </Modal>
                  </>
                );
              })()}
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <View style={styles.cardText}>
                <ThemedText style={styles.rowTitle}>Protected access</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  How you reach the Protected rooms from the Gallery. Drag the
                  edge tab up or down to move it; with None, the rooms still
                  open from Open Protected below.
                </ThemedText>
              </View>
              {(() => {
                const options = [
                  {
                    label: 'Both',
                    value: 'both',
                    sub: 'Slim strip and edge tab',
                  },
                  {
                    label: 'Slim strip',
                    value: 'strip',
                    sub: 'The strip under the summary cards',
                  },
                  {
                    label: 'Edge tab',
                    value: 'edge',
                    sub: 'The pull tab on the right edge',
                  },
                  {
                    label: 'None',
                    value: 'none',
                    sub: 'No Gallery door — Open Protected below only',
                  },
                ] as const;
                const current =
                  options.find((o) => o.value === vault.protectedAccess) ??
                  options[0];
                return (
                  <>
                    <Pressable
                      onPress={() => setAccessMenuOpen(true)}
                      accessibilityRole="button"
                      accessibilityLabel={`Protected access, currently ${current.label}`}
                      accessibilityHint="Opens the access choices"
                      style={({ pressed }) => [
                        styles.dropdown,
                        { borderColor: theme.border },
                        pressed && styles.pressed,
                      ]}>
                      <ThemedText type="smallBold" style={styles.cardText}>
                        {current.label}
                      </ThemedText>
                      <ThemedText
                        type="subtitle"
                        themeColor="textSecondary"
                        style={styles.dropdownChevron}>
                        ›
                      </ThemedText>
                    </Pressable>
                    <Modal
                      visible={accessMenuOpen}
                      transparent
                      animationType="slide"
                      onRequestClose={() => setAccessMenuOpen(false)}>
                      <View style={styles.sheetRoot}>
                        <Pressable
                          style={styles.sheetBackdrop}
                          onPress={() => setAccessMenuOpen(false)}
                          accessibilityRole="button"
                          accessibilityLabel="Close Protected access choices"
                        />
                        <View
                          accessibilityViewIsModal
                          accessibilityLabel="Protected access choices"
                          style={[
                            styles.sheet,
                            {
                              backgroundColor: theme.surface,
                              borderTopColor: theme.border,
                              paddingBottom: insets.bottom + Spacing.three,
                            },
                          ]}>
                          <ThemedText style={styles.rowTitle}>
                            Protected access
                          </ThemedText>
                          {options.map((option) => {
                            const selected =
                              vault.protectedAccess === option.value;
                            return (
                              <Pressable
                                key={option.value}
                                onPress={() => {
                                  void vault.setProtectedAccess(option.value);
                                  setAccessMenuOpen(false);
                                }}
                                accessibilityRole="radio"
                                accessibilityState={{ selected }}
                                accessibilityLabel={`${option.label}. ${option.sub}`}
                                style={({ pressed }) => [
                                  styles.sheetOption,
                                  pressed && styles.pressed,
                                ]}>
                                <View style={styles.cardText}>
                                  <ThemedText type="smallBold">
                                    {option.label}
                                  </ThemedText>
                                  <ThemedText
                                    type="small"
                                    themeColor="textSecondary">
                                    {option.sub}
                                  </ThemedText>
                                </View>
                                {selected ? (
                                  <ThemedText
                                    type="subtitle"
                                    style={{ color: theme.primary }}>
                                    ✓
                                  </ThemedText>
                                ) : null}
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    </Modal>
                  </>
                );
              })()}
              {vault.protectedRooms !== 'none' ? (
              <Pressable
                onPress={() =>
                  router.navigate({ pathname: '/', params: { protected: '1' } })
                }
                accessibilityRole="button"
                accessibilityLabel="Open Protected rooms"
                style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}>
                <View style={styles.cardText}>
                  <ThemedText style={styles.rowTitle}>Open Protected</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Sensitive and Private rooms, whatever the access choice above
                  </ThemedText>
                </View>
                <ThemedText type="subtitle" themeColor="textSecondary">
                  ›
                </ThemedText>
              </Pressable>
              ) : null}
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <ToggleRow
                title="Exclude password apps"
                sub="Content that looks like a password isn't saved at all. Android doesn't reveal which app copied something, so ClipKeep recognises the password itself"
                value={excludeCredentials}
                onValueChange={(value) => {
                  setExcludeCredentialsState(value);
                  void setExcludeCredentials(value);
                }}
              />
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              HISTORY
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <View style={styles.cardText}>
                <ThemedText style={styles.rowTitle}>History limit</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  Past the limit, the oldest unpinned clips are removed. Pinned clips are
                  always kept
                </ThemedText>
              </View>
              <View style={styles.chipRow}>
                {HISTORY_LIMIT_OPTIONS.map((option) => {
                  const selected = historyLimit === option.value;
                  return (
                    <Pressable
                      key={option.label}
                      onPress={() => void applyHistoryLimit(option.value)}
                      style={[
                        styles.chip,
                        { borderColor: theme.border },
                        selected && { backgroundColor: theme.primary, borderColor: theme.primary },
                      ]}>
                      <ThemedText
                        type="smallBold"
                        style={selected ? { color: theme.onPrimary } : undefined}>
                        {option.label}
                      </ThemedText>
                    </Pressable>
                  );
                })}
              </View>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <Pressable
                onPress={confirmClearHistory}
                style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}>
                <View style={styles.cardText}>
                  <ThemedText style={[styles.rowTitle, { color: theme.danger }]}>
                    Clear history
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Deletes every clip, on this phone and in the cloud
                  </ThemedText>
                </View>
                <ThemedText type="subtitle" themeColor="textSecondary">
                  ›
                </ThemedText>
              </Pressable>
              {historyNote ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  <ThemedText type="small" style={styles.noteText}>
                    {historyNote}
                  </ThemedText>
                </>
              ) : null}
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              SNIPPETS
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <TextInput
                value={snippetName}
                onChangeText={setSnippetNameState}
                onBlur={saveSnippetName}
                onSubmitEditing={saveSnippetName}
                placeholder="Your name"
                placeholderTextColor={theme.textSecondary}
                style={[
                  styles.input,
                  {
                    color: theme.text,
                    borderColor: theme.border,
                    backgroundColor: theme.background,
                  },
                ]}
                autoCapitalize="words"
                autoCorrect={false}
                returnKeyType="done"
              />
              <ThemedText type="small" themeColor="textSecondary">
                Fills {'{myName}'} in your snippets automatically. Kept on this phone only.
              </ThemedText>
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              APPEARANCE
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <View style={styles.cardText}>
                <ThemedText style={styles.rowTitle}>Summary cards</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  The All clips, Pinned, Boards, and Snippets cards on the Gallery.
                  Transparent drops the solid colour fill and carries each card’s
                  colour in its count and border instead
                </ThemedText>
              </View>
              <View style={styles.chipRow}>
                {(
                  [
                    { label: 'Coloured', value: 'coloured' },
                    { label: 'Transparent', value: 'transparent' },
                  ] as const
                ).map((option) => {
                  const selected = summaryCardStyle === option.value;
                  return (
                    <Pressable
                      key={option.value}
                      onPress={() => {
                        setSummaryCardStyleState(option.value);
                        void setSummaryCardStyle(option.value);
                      }}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                      style={[
                        styles.chip,
                        { borderColor: theme.border },
                        selected && {
                          backgroundColor: theme.primary,
                          borderColor: theme.primary,
                        },
                      ]}>
                      <ThemedText
                        type="smallBold"
                        style={selected ? { color: theme.onPrimary } : undefined}>
                        {option.label}
                      </ThemedText>
                    </Pressable>
                  );
                })}
              </View>
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              ABOUT
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
              <View style={styles.aboutRow}>
                <Image source={require('@/assets/images/icon.png')} style={styles.aboutLogo} />
                <View style={styles.cardText}>
                  <ThemedText style={styles.rowTitle}>ClipKeep</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Clipboard history and snippets, synced across your devices.
                  </ThemedText>
                </View>
              </View>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <ThemedText type="small">
                Version {APP_VERSION}
                {Updates.channel ? ` · ${Updates.channel} channel` : ''}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {UPDATE_LINE}
              </ThemedText>
              <ThemedText type="small">StarterDev</ThemedText>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <LinkRow label="starterdev.com" url="https://starterdev.com" />
              <LinkRow label="ClipKeep on GitHub" url="https://github.com/femisowems/clipkeep-mobile" />
              <LinkRow label="Privacy policy" url="https://clipkeep.starterdev.com/privacy" />
              <LinkRow
                label="Send feedback"
                url="mailto:clipkeep@starterdev.com?subject=ClipKeep%20feedback"
                last
              />
            </ThemedView>
          </View>
        </ScrollView>
      </SafeAreaView>
    </ThemedView>
  );
}

function ToggleRow({
  title,
  sub,
  value,
  onValueChange,
}: {
  title: string;
  sub: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.cardRow}>
      <View style={styles.cardText}>
        <ThemedText style={styles.rowTitle}>{title}</ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          {sub}
        </ThemedText>
      </View>
      <Switch
        value={value}
        onValueChange={onValueChange}
        trackColor={{ false: theme.border, true: theme.primary }}
      />
    </View>
  );
}

function LinkRow({ label, url, last }: { label: string; url: string; last?: boolean }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => Linking.openURL(url)}
      style={({ pressed }) => [
        styles.linkRow,
        !last && styles.linkRowDivider,
        !last && { borderBottomColor: theme.border },
        pressed && styles.pressed,
      ]}>
      <ThemedText type="smallBold" style={[styles.cardText, { color: theme.brand }]}>
        {label}
      </ThemedText>
      <ThemedText type="subtitle" themeColor="textSecondary">
        ›
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safeArea: { flex: 1 },
  content: {
    padding: Spacing.three,
    gap: Spacing.four,
    // Clear of the integrated bar overlay (raised centre
    // action included).
    paddingBottom: 112,
  },
  group: { gap: Spacing.two },
  groupLabel: { ...TypeScale.sectionLabel, textTransform: 'uppercase' },
  card: {
    borderWidth: 1,
    borderRadius: 16,
    padding: Spacing.three,
    gap: Spacing.two + 2,
  },
  cardText: { flex: 1 },
  rowTitle: { ...TypeScale.rowTitle },
  vaultForm: { gap: Spacing.two },
  vaultInput: {
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
  },
  vaultInputText: {
    fontSize: 14,
    fontFamily: Fonts.sans,
  },
  vaultFormRow: { flexDirection: 'row', gap: Spacing.three, alignItems: 'center' },
  divider: { height: 1 },
  accountRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarLetter: { fontSize: 18, fontWeight: '800' },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4 },
  badgeText: { fontSize: 10, fontWeight: '800', letterSpacing: 0.5 },
  cardRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  noteText: { lineHeight: 19 },
  chipRow: { flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' },
  chip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
    fontFamily: Fonts.sans,
  },
  aboutRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  aboutLogo: { width: 46, height: 46, borderRadius: 11 },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingVertical: 6,
  },
  linkRowDivider: { borderBottomWidth: 1, paddingBottom: 10, marginBottom: 4 },
  pressed: { opacity: 0.75 },
  dropdown: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 10,
  },
  dropdownChevron: { transform: [{ rotate: '90deg' }] },
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    padding: Spacing.three,
    gap: Spacing.two,
  },
  sheetOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingVertical: Spacing.two,
  },
});
