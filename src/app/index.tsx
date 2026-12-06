import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShareIntent } from 'expo-share-intent';

import { ClipDetail } from '@/components/clip-detail';
import { ClipTile } from '@/components/clip-tile';
import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BottomTabInset, Spacing } from '@/constants/theme';
import { pullAll, pushPending } from '@/lib/api';
import { captureClipboard, captureSharedText } from '@/lib/capture';
import { countPendingPush, listBoards, listClips, type BoardCount } from '@/lib/db';
import { useSession } from '@/lib/session';
import type { StoredClip } from '@/lib/types';

/**
 * The Gallery (Design C): boards first, then the tile grid. Slice 1
 * pulled clips in from the cloud; slice 2 adds deliberate capture
 * (the Save button + the Android share sheet) and push, so clips
 * can start here and reach the Mac.
 */
export default function GalleryScreen() {
  const { tokens } = useSession();
  const [clips, setClips] = useState<StoredClip[]>([]);
  const [boards, setBoards] = useState<BoardCount[]>([]);
  const [board, setBoard] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [selected, setSelected] = useState<StoredClip | null>(null);

  const reload = useCallback(async () => {
    const [all, boardCounts, pending] = await Promise.all([
      listClips(),
      listBoards(),
      countPendingPush(),
    ]);
    setClips(all);
    setBoards(boardCounts);
    setPendingCount(pending);
  }, []);

  /** Push local captures, then pull + apply + reload, with no
   *  state writes of its own. Returns false on failure. */
  const doSync = useCallback(async (): Promise<boolean> => {
    try {
      await pushPending(tokens);
      await pullAll(tokens);
      await reload();
      return true;
    } catch {
      return false;
    }
  }, [tokens, reload]);

  const sync = useCallback(async () => {
    setSyncing(true);
    setError(null);
    const ok = await doSync();
    if (!ok) setError('Sync failed. Check your connection and try again.');
    setSyncing(false);
  }, [doSync]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await reload();
      if (cancelled) return;
      setSyncing(true);
      const ok = await doSync();
      if (cancelled) return;
      if (!ok) setError('Sync failed. Check your connection and try again.');
      setSyncing(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reload, doSync]);

  const capture = useCallback(async () => {
    setCapturing(true);
    setNote(null);
    setError(null);
    const result = await captureClipboard();
    if (result.status === 'saved') {
      await reload();
      const ok = await doSync();
      setNote(ok ? 'Saved and synced ✓' : 'Saved on this phone — will sync when you reconnect.');
    } else if (result.status === 'duplicate') {
      setNote("That's already your newest clip.");
    } else if (result.status === 'empty') {
      setNote('Nothing to save — copy something first, then tap Save.');
    } else {
      setNote(result.message);
    }
    setCapturing(false);
  }, [reload, doSync]);

  // Share-sheet arrivals (Android intent; a dev-build feature —
  // Expo Go has no share target). Saved through the capture path.
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent();
  const shareHandled = useRef(false);
  useEffect(() => {
    if (!hasShareIntent || shareHandled.current) return;
    shareHandled.current = true;
    (async () => {
      const shared = shareIntent.webUrl ?? shareIntent.text ?? null;
      resetShareIntent();
      if (!shared) return;
      const result = await captureSharedText(shared);
      if (result.status === 'saved') {
        await reload();
        const ok = await doSync();
        setNote(ok ? 'Shared clip saved and synced ✓' : 'Shared clip saved on this phone.');
      } else if (result.status === 'duplicate') {
        setNote("That shared clip is already your newest clip.");
      }
    })();
  }, [hasShareIntent, shareIntent, resetShareIntent, reload, doSync]);

  const visible = useMemo(
    () => (board ? clips.filter((clip) => clip.board === board) : clips),
    [clips, board],
  );

  return (
    <ThemedView style={styles.container}>
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <View style={styles.header}>
          <ThemedText type="title">Gallery</ThemedText>
          {syncing ? (
            <ActivityIndicator />
          ) : (
            <ThemedText type="small" themeColor="textSecondary">
              {clips.length} {clips.length === 1 ? 'clip' : 'clips'}
              {pendingCount > 0 ? ` · ${pendingCount} to sync` : ''}
            </ThemedText>
          )}
        </View>

        <View style={styles.captureBar}>
          <Pressable
            onPress={capture}
            disabled={capturing}
            style={({ pressed }) => [
              styles.captureButton,
              (pressed || capturing) && styles.pressed,
            ]}>
            {capturing ? (
              <ActivityIndicator color="#FFFFFF" />
            ) : (
              <ThemedText type="smallBold" style={styles.captureLabel}>
                ＋ Save clipboard
              </ThemedText>
            )}
          </Pressable>
          {note ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              {note}
            </ThemedText>
          ) : null}
        </View>

        {boards.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chips}>
            <BoardChip label={`All · ${clips.length}`} active={board === null} onPress={() => setBoard(null)} />
            {boards.map((b) => (
              <BoardChip
                key={b.name}
                label={`${b.name} · ${b.count}`}
                active={board === b.name}
                onPress={() => setBoard(b.name)}
              />
            ))}
          </ScrollView>
        ) : null}

        {error ? (
          <ThemedText type="small" style={styles.error}>
            {error}
          </ThemedText>
        ) : null}

        <FlatList
          data={visible}
          keyExtractor={(clip) => clip.id}
          numColumns={2}
          columnWrapperStyle={styles.row}
          contentContainerStyle={styles.grid}
          renderItem={({ item }) => <ClipTile clip={item} tokens={tokens} onPress={setSelected} />}
          refreshControl={<RefreshControl refreshing={syncing} onRefresh={sync} />}
          ListEmptyComponent={
            syncing ? undefined : (
              <View style={styles.empty}>
                <ThemedText type="subtitle">
                  {board ? 'Nothing on this board yet' : 'No clips yet'}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary" style={styles.emptyText}>
                  {board
                    ? 'Clips filed to this board on your Mac will appear here.'
                    : 'Copy something anywhere, then tap Save clipboard above. Clips from your Mac appear here too once sync is on there (Settings → Account).'}
                </ThemedText>
              </View>
            )
          }
        />
      </SafeAreaView>

      <ClipDetail clip={selected} tokens={tokens} onClose={() => setSelected(null)} />
    </ThemedView>
  );
}

function BoardChip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable onPress={onPress}>
      <ThemedView type={active ? 'backgroundSelected' : 'backgroundElement'} style={styles.chip}>
        <ThemedText type="small" themeColor={active ? 'text' : 'textSecondary'}>
          {label}
        </ThemedText>
      </ThemedView>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safeArea: { flex: 1 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.two,
  },
  chips: {
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.two,
  },
  captureBar: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.two,
    gap: Spacing.one,
  },
  captureButton: {
    backgroundColor: BRAND_ACCENT,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
  },
  captureLabel: { color: '#FFFFFF' },
  note: { textAlign: 'center' },
  pressed: { opacity: 0.75 },
  chip: {
    borderRadius: 999,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.one + 2,
  },
  error: { color: '#C0392B', paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  grid: {
    paddingHorizontal: Spacing.three,
    paddingBottom: BottomTabInset + Spacing.three,
    gap: Spacing.two,
    flexGrow: 1,
  },
  row: { gap: Spacing.two },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.six,
  },
  emptyText: { textAlign: 'center', lineHeight: 20 },
});
