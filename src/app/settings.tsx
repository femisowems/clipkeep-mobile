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
import { BottomTabInset, Fonts, Spacing } from '@/constants/theme';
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
 * Settings: who is signed in, what the local store holds, a manual
 * sync, the {myName} profile name for snippets, and sign-out.
 * (Design C's fuller settings — retention,
 * capture options — arrive with the slices that need them.)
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

  return (
    <ThemedView style={styles.container}>
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <ScrollView contentContainerStyle={styles.content}>
          <ThemedText type="title">Settings</ThemedText>

          <View style={styles.section}>
            <ThemedText type="smallBold" themeColor="textSecondary">
              ACCOUNT
            </ThemedText>
            <ThemedText>{email ?? ''}</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Same account as ClipKeep on your Mac.
            </ThemedText>
          </View>

          <View style={styles.section}>
            <ThemedText type="smallBold" themeColor="textSecondary">
              ON THIS PHONE
            </ThemedText>
            <ThemedText type="small">
              {clipCount === null ? '…' : `${clipCount} clip${clipCount === 1 ? '' : 's'}`}
              {lastRev !== null && lastRev > 0 ? ` · sync position ${lastRev}` : ''}
              {pendingCount > 0 ? ` · ${pendingCount} waiting to sync` : ''}
            </ThemedText>
            {note ? <ThemedText type="small">{note}</ThemedText> : null}
            <Pressable
              onPress={syncNow}
              disabled={syncing}
              style={({ pressed }) => [
                styles.secondaryButton,
                { borderColor: theme.border },
                pressed && styles.pressed,
              ]}>
              {syncing ? (
                <ActivityIndicator />
              ) : (
                <ThemedText type="smallBold">Sync now</ThemedText>
              )}
            </Pressable>
          </View>

          <View style={styles.section}>
            <ThemedText type="smallBold" themeColor="textSecondary">
              SNIPPETS
            </ThemedText>
            <TextInput
              value={snippetName}
              onChangeText={setSnippetNameState}
              onBlur={saveSnippetName}
              onSubmitEditing={saveSnippetName}
              placeholder="Your name"
              placeholderTextColor={theme.textSecondary}
              style={[styles.input, { color: theme.text, borderColor: theme.border }]}
              autoCapitalize="words"
              autoCorrect={false}
              returnKeyType="done"
            />
            <ThemedText type="small" themeColor="textSecondary">
              Fills {'{myName}'} in your snippets automatically. Kept on this phone only.
            </ThemedText>
          </View>

          <View style={styles.section}>
            <ThemedText type="smallBold" themeColor="textSecondary">
              ABOUT
            </ThemedText>
            <View style={styles.aboutRow}>
              <Image source={require('@/assets/images/icon.png')} style={styles.aboutLogo} />
              <View style={styles.aboutText}>
                <ThemedText type="smallBold">ClipKeep</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  Clipboard history and snippets, synced across your devices.
                </ThemedText>
              </View>
            </View>
            <ThemedText type="small">
              Version {APP_VERSION}
              {Updates.channel ? ` · ${Updates.channel} channel` : ''}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {UPDATE_LINE}
            </ThemedText>
            <ThemedText type="small">Built by Femi Sowemimo · StarterDev</ThemedText>
            <Pressable onPress={() => Linking.openURL('https://starterdev.com')}>
              <ThemedText type="smallBold" style={{ color: theme.brand }}>
                starterdev.com
              </ThemedText>
            </Pressable>
            <Pressable
              onPress={() => Linking.openURL('https://github.com/femisowems/clipkeep-mobile')}>
              <ThemedText type="smallBold" style={{ color: theme.brand }}>
                ClipKeep on GitHub
              </ThemedText>
            </Pressable>
            <Pressable
              onPress={() => Linking.openURL('https://femisowems.github.io/clipkeep/privacy.html')}>
              <ThemedText type="smallBold" style={{ color: theme.brand }}>
                Privacy policy
              </ThemedText>
            </Pressable>
          </View>

          <Pressable
            onPress={confirmSignOut}
            style={({ pressed }) => [
              styles.signOutButton,
              { backgroundColor: theme.danger },
              pressed && styles.pressed,
            ]}>
            <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
              Sign out
            </ThemedText>
          </Pressable>
        </ScrollView>
      </SafeAreaView>
    </ThemedView>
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
  section: { gap: Spacing.two },
  aboutRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  aboutLogo: { width: 46, height: 46, borderRadius: 11 },
  aboutText: { flex: 1 },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    fontFamily: Fonts.sans,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
  },
  secondaryButton: {
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    borderWidth: 1,
    marginTop: Spacing.one,
  },
  signOutButton: {
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
  },
  pressed: { opacity: 0.75 },
});
