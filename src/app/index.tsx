import { useCallback, useEffect, useMemo, useState } from 'react';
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

import { ClipDetail } from '@/components/clip-detail';
import { ClipTile } from '@/components/clip-tile';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BottomTabInset, Spacing } from '@/constants/theme';
import { pullAll } from '@/lib/api';
import { listBoards, listClips, type BoardCount } from '@/lib/db';
import { useSession } from '@/lib/session';
import type { StoredClip } from '@/lib/types';

/**
 * The Gallery (Design C): boards first, then the tile grid. Slice 1
 * is pull-only — clips arrive from the cloud (copied on the Mac,
 * once sync is on there); capture and push land in later slices.
 */
export default function GalleryScreen() {
  const { tokens } = useSession();
  const [clips, setClips] = useState<StoredClip[]>([]);
  const [boards, setBoards] = useState<BoardCount[]>([]);
  const [board, setBoard] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<StoredClip | null>(null);

  const reload = useCallback(async () => {
    const [all, boardCounts] = await Promise.all([listClips(), listBoards()]);
    setClips(all);
    setBoards(boardCounts);
  }, []);

  /** Pull + apply + reload, with no state writes of its own.
   *  Returns false on failure. */
  const doPull = useCallback(async (): Promise<boolean> => {
    try {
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
    const ok = await doPull();
    if (!ok) setError('Sync failed. Check your connection and try again.');
    setSyncing(false);
  }, [doPull]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await reload();
      if (cancelled) return;
      setSyncing(true);
      const ok = await doPull();
      if (cancelled) return;
      if (!ok) setError('Sync failed. Check your connection and try again.');
      setSyncing(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reload, doPull]);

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
            </ThemedText>
          )}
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
                    : 'Turn on sync in ClipKeep on your Mac (Settings → Account), copy something, and it will appear here. Pull down to refresh.'}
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
