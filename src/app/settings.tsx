import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BottomTabInset, Fonts, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { pullAll, pushPending } from '@/lib/api';
import { countClips, countPendingPush, getLastRev, getSnippetName, setSnippetName } from '@/lib/db';
import { useSession } from '@/lib/session';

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

/**
 * Settings (Design C grouped cards): the account header with
 * avatar and Signed-in badge, the SYNC card (status + Sync now),
 * the SNIPPETS card ({myName} for fill-ins), and the ABOUT card.
 * Only behaviour that exists is drawn — no mockup-only rows.
 */
export default function SettingsScreen() {
  const { email, signOut, tokens } = useSession();
  const theme = useTheme();
  const [clipCount, setClipCount] = useState<number | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [lastRev, setLastRev] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [snippetName, setSnippetNameState] = useState('');

  const reloadStats = useCallback(async () => {
    const [count, rev, pending] = await Promise.all([countClips(), getLastRev(), countPendingPush()]);
    setClipCount(count);
    setLastRev(rev);
    setPendingCount(pending);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [count, rev, pending, name] = await Promise.all([
        countClips(),
        getLastRev(),
        countPendingPush(),
        getSnippetName(),
      ]);
      if (cancelled) return;
      setClipCount(count);
      setLastRev(rev);
      setPendingCount(pending);
      setSnippetNameState(name);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const saveSnippetName = () => {
    void setSnippetName(snippetName.trim());
  };

  const syncNow = async () => {
    setSyncing(true);
    setNote(null);
    try {
      const push = await pushPending(tokens);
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
            </ThemedView>
          </View>

          <View style={styles.group}>
            <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
              SYNC
            </ThemedText>
            <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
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
              <ThemedText type="small">Built by Femi Sowemimo · StarterDev</ThemedText>
              <View style={[styles.divider, { backgroundColor: theme.border }]} />
              <LinkRow label="starterdev.com" url="https://starterdev.com" />
              <LinkRow label="ClipKeep on GitHub" url="https://github.com/femisowems/clipkeep-mobile" />
              <LinkRow
                label="Privacy policy"
                url="https://femisowems.github.io/clipkeep/privacy.html"
                last
              />
            </ThemedView>
          </View>
        </ScrollView>
      </SafeAreaView>
    </ThemedView>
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
    paddingBottom: BottomTabInset + Spacing.three,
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
});
