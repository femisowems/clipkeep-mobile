import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BottomTabInset, Spacing } from '@/constants/theme';
import { pullAll, pushPending } from '@/lib/api';
import { countClips, countPendingPush, getLastRev } from '@/lib/db';
import { useSession } from '@/lib/session';

/**
 * Settings: who is signed in, what the local store holds, a manual
 * sync, and sign-out. (Design C's fuller settings — retention,
 * capture options — arrive with the slices that need them.)
 */
export default function SettingsScreen() {
  const { email, signOut, tokens } = useSession();
  const [clipCount, setClipCount] = useState<number | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [lastRev, setLastRev] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const reloadStats = useCallback(async () => {
    const [count, rev, pending] = await Promise.all([countClips(), getLastRev(), countPendingPush()]);
    setClipCount(count);
    setLastRev(rev);
    setPendingCount(pending);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [count, rev, pending] = await Promise.all([
        countClips(),
        getLastRev(),
        countPendingPush(),
      ]);
      if (cancelled) return;
      setClipCount(count);
      setLastRev(rev);
      setPendingCount(pending);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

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
      setNote(parts.length > 0 ? `Synced — ${parts.join(', ')}.` : 'Already up to date.');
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
              style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]}>
              {syncing ? (
                <ActivityIndicator />
              ) : (
                <ThemedText type="smallBold">Sync now</ThemedText>
              )}
            </Pressable>
          </View>

          <Pressable
            onPress={confirmSignOut}
            style={({ pressed }) => [styles.signOutButton, pressed && styles.pressed]}>
            <ThemedText type="smallBold" style={styles.signOutText}>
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
  secondaryButton: {
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#88888855',
    marginTop: Spacing.one,
  },
  signOutButton: {
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    backgroundColor: '#C0392B',
  },
  signOutText: { color: '#FFFFFF' },
  pressed: { opacity: 0.75 },
});
