import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShareIntent } from 'expo-share-intent';

import { ClipDetail, type ClipPatch } from '@/components/clip-detail';
import { ClipTile } from '@/components/clip-tile';
import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BoardCoverColors, CardActiveRing, CardColors, Fonts, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { pullAll, pushPending } from '@/lib/api';
import { captureClipboard, captureSharedImage, captureSharedText } from '@/lib/capture';
import {
  addExtraBoard,
  countPendingPush,
  countPinned,
  listBoards,
  listClips,
  listExtraBoards,
  mutateClip,
  type BoardCount,
} from '@/lib/db';
import { useSession } from '@/lib/session';
import type { StoredClip } from '@/lib/types';

/**
 * The Gallery (Design C): header + sync state, search, the three
 * summary cards (All clips / Pinned / Boards), then the tile grid —
 * with the capture button pinned at the bottom. Slice 1 pulled clips
 * in from the cloud; slice 2 added deliberate capture + push; slice 3
 * adds search, the summary cards, the Boards screen and Pinned view,
 * and clip mutations (pin / board / delete) that sync back out.
 * Roadmap #8 adds the fourth summary card: the Snippets filter.
 */

const CARD_ALL = CardColors.all;
const CARD_PINNED = CardColors.pinned;
const CARD_BOARDS = CardColors.boards;
const CARD_SNIPPETS = CardColors.snippets;
const BOARD_COVER_COLORS = BoardCoverColors;

function coverColor(name: string): string {
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  return BOARD_COVER_COLORS[sum % BOARD_COVER_COLORS.length];
}

function matchesQuery(clip: StoredClip, query: string): boolean {
  const haystack = [clip.text, clip.linkTitle, clip.sourceApp, clip.ocrText, clip.file?.name]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return haystack.includes(query);
}

export default function GalleryScreen() {
  const { tokens } = useSession();
  const theme = useTheme();
  const [clips, setClips] = useState<StoredClip[]>([]);
  const [boards, setBoards] = useState<BoardCount[]>([]);
  const [pinnedCount, setPinnedCount] = useState(0);
  const [board, setBoard] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [snippetsOnly, setSnippetsOnly] = useState(false);
  const [view, setView] = useState<'grid' | 'boards'>('grid');
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [selected, setSelected] = useState<StoredClip | null>(null);

  const reload = useCallback(async () => {
    const [all, boardCounts, extras, pinned, pending] = await Promise.all([
      listClips(),
      listBoards(),
      listExtraBoards(),
      countPinned(),
      countPendingPush(),
    ]);
    const known = new Set(boardCounts.map((b) => b.name));
    const merged = [
      ...boardCounts,
      ...extras.filter((name) => !known.has(name)).map((name) => ({ name, count: 0 })),
    ].sort((a, b) => a.name.localeCompare(b.name));
    setClips(all);
    setBoards(merged);
    setPinnedCount(pinned);
    setPendingCount(pending);
  }, []);

  /** Push local changes, then pull + apply + reload, with no state
   *  writes of its own. Returns false on failure — including a
   *  push pass that left items behind (per-item failures don't
   *  throw), so a "synced ✓" note never overclaims. */
  const doSync = useCallback(async (): Promise<boolean> => {
    try {
      const summary = await pushPending(tokens);
      await pullAll(tokens);
      await reload();
      return summary.failed === 0;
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
      const sharedImage = shared
        ? null
        : (shareIntent.files?.find((f) => (f.mimeType ?? '').startsWith('image/')) ?? null);
      resetShareIntent();
      if (shared) {
        const result = await captureSharedText(shared);
        if (result.status === 'saved') {
          await reload();
          const ok = await doSync();
          setNote(ok ? 'Shared clip saved and synced ✓' : 'Shared clip saved on this phone.');
        } else if (result.status === 'duplicate') {
          setNote("That shared clip is already your newest clip.");
        }
      } else if (sharedImage) {
        const result = await captureSharedImage(sharedImage);
        if (result.status === 'saved') {
          await reload();
          const ok = await doSync();
          setNote(ok ? 'Shared image saved and synced ✓' : 'Shared image saved on this phone.');
        } else if (result.status === 'duplicate') {
          setNote("That shared image is already your newest clip.");
        } else if (result.status === 'failed') {
          setNote(result.message);
        }
      }
    })();
  }, [hasShareIntent, shareIntent, resetShareIntent, reload, doSync]);

  /** Detail-view mutations: persist locally, refresh the grid, and
   *  push the change out in the background. A delete returns null —
   *  the detail closes. */
  const mutateSelected = useCallback(
    async (patch: ClipPatch): Promise<StoredClip | null> => {
      if (!selected) return null;
      const updated = await mutateClip(selected.id, patch);
      setSelected(updated);
      await reload();
      void doSync();
      return updated;
    },
    [selected, reload, doSync],
  );

  const createBoard = useCallback(async () => {
    const name = newBoardName.trim();
    if (!name) return;
    await addExtraBoard(name);
    setNewBoardName('');
    setCreatingBoard(false);
    await reload();
    setBoard(name);
    setPinnedOnly(false);
    setSnippetsOnly(false);
    setView('grid');
  }, [newBoardName, reload]);

  const openBoard = useCallback((name: string) => {
    setBoard(name);
    setPinnedOnly(false);
    setSnippetsOnly(false);
    setView('grid');
  }, []);

  const snippetCount = useMemo(() => clips.filter((clip) => clip.isSnippet === true).length, [clips]);

  const visible = useMemo(() => {
    let out = clips;
    if (board) out = out.filter((clip) => clip.board === board);
    if (pinnedOnly) out = out.filter((clip) => clip.pinned);
    if (snippetsOnly) out = out.filter((clip) => clip.isSnippet === true);
    const q = query.trim().toLowerCase();
    if (q) out = out.filter((clip) => matchesQuery(clip, q));
    return out;
  }, [clips, board, pinnedOnly, snippetsOnly, query]);

  const searching = query.trim().length > 0;

  return (
    <ThemedView style={styles.container}>
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <View style={styles.header}>
          <ThemedText type="title">ClipKeep</ThemedText>
          {syncing ? (
            <ActivityIndicator />
          ) : (
            <ThemedText type="small" themeColor="textSecondary">
              {pendingCount > 0 ? `${pendingCount} to sync` : 'Synced'}
            </ThemedText>
          )}
        </View>

        <View style={styles.searchWrap}>
          <ThemedView type="backgroundElement" style={styles.searchBar}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search history…"
              placeholderTextColor={theme.textSecondary}
              style={[styles.searchInput, { color: theme.text }]}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              returnKeyType="search"
            />
            {searching ? (
              <Pressable onPress={() => setQuery('')} hitSlop={10}>
                <ThemedText type="smallBold" themeColor="textSecondary">
                  ✕
                </ThemedText>
              </Pressable>
            ) : null}
          </ThemedView>
        </View>

        {!searchFocused && !searching ? (
          <View style={styles.cards}>
            <SummaryCard
              color={CARD_ALL}
              count={clips.length}
              label="All clips"
              active={view === 'grid' && !board && !pinnedOnly && !snippetsOnly}
              onPress={() => {
                setBoard(null);
                setPinnedOnly(false);
                setSnippetsOnly(false);
                setView('grid');
              }}
            />
            <SummaryCard
              color={CARD_PINNED}
              count={pinnedCount}
              label="Pinned"
              active={view === 'grid' && pinnedOnly}
              onPress={() => {
                setBoard(null);
                setPinnedOnly(true);
                setSnippetsOnly(false);
                setView('grid');
              }}
            />
            <SummaryCard
              color={CARD_BOARDS}
              count={boards.length}
              label="Boards"
              active={view === 'boards'}
              onPress={() => setView('boards')}
            />
            <SummaryCard
              color={CARD_SNIPPETS}
              count={snippetCount}
              label="Snippets"
              active={view === 'grid' && snippetsOnly}
              onPress={() => {
                setBoard(null);
                setPinnedOnly(false);
                setSnippetsOnly(true);
                setView('grid');
              }}
            />
          </View>
        ) : null}

        {board && view === 'grid' ? (
          <View style={styles.boardBar}>
            <ThemedText type="smallBold" numberOfLines={1} style={styles.boardBarLabel}>
              Board: {board}
            </ThemedText>
            <Pressable onPress={() => setBoard(null)} hitSlop={10}>
              <ThemedText type="smallBold" themeColor="textSecondary">
                ✕ Show all
              </ThemedText>
            </Pressable>
          </View>
        ) : null}

        {error ? (
          <ThemedText type="small" style={[styles.error, { color: theme.danger }]}>
            {error}
          </ThemedText>
        ) : null}

        {view === 'boards' ? (
          <ScrollView contentContainerStyle={styles.boardsList}>
            {boards.map((b) => (
              <Pressable key={b.name} onPress={() => openBoard(b.name)}>
                <View style={styles.boardRowItem}>
                  <View style={[styles.boardCover, { backgroundColor: coverColor(b.name) }]}>
                    <ThemedText type="subtitle" style={{ color: theme.onPrimary }}>
                      {b.name.charAt(0).toUpperCase()}
                    </ThemedText>
                  </View>
                  <View style={styles.boardRowText}>
                    <ThemedText type="smallBold" numberOfLines={1}>
                      {b.name}
                    </ThemedText>
                    <ThemedText type="small" themeColor="textSecondary">
                      {b.count} {b.count === 1 ? 'clip' : 'clips'}
                    </ThemedText>
                  </View>
                  <ThemedText type="subtitle" themeColor="textSecondary">
                    ›
                  </ThemedText>
                </View>
              </Pressable>
            ))}
            {creatingBoard ? (
              <View style={styles.newBoardRow}>
                <TextInput
                  value={newBoardName}
                  onChangeText={setNewBoardName}
                  placeholder="Board name"
                  placeholderTextColor={theme.textSecondary}
                  style={[styles.newBoardInput, { color: theme.text, borderColor: theme.border }]}
                  returnKeyType="done"
                  onSubmitEditing={createBoard}
                  autoFocus
                />
                <Pressable
                  onPress={createBoard}
                  style={({ pressed }) => [styles.newBoardButton, pressed && styles.pressed]}>
                  <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
                    Add
                  </ThemedText>
                </Pressable>
                <Pressable
                  onPress={() => {
                    setCreatingBoard(false);
                    setNewBoardName('');
                  }}
                  hitSlop={10}>
                  <ThemedText type="small" themeColor="textSecondary">
                    Cancel
                  </ThemedText>
                </Pressable>
              </View>
            ) : (
              <Pressable onPress={() => setCreatingBoard(true)}>
                <ThemedText type="linkPrimary" style={styles.newBoardLink}>
                  ＋ New board
                </ThemedText>
              </Pressable>
            )}
            <ThemedText type="small" themeColor="textSecondary" style={styles.boardsNote}>
              A new board lives on this phone until its first clip — then it syncs everywhere.
            </ThemedText>
          </ScrollView>
        ) : (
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
                    {searching
                      ? 'No matches'
                      : board
                        ? 'Nothing on this board yet'
                        : pinnedOnly
                          ? 'Nothing pinned yet'
                          : snippetsOnly
                            ? 'No snippets yet'
                            : 'No clips yet'}
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary" style={styles.emptyText}>
                    {searching
                      ? 'Try a different word — search covers clip text, link titles, source apps, and text inside images.'
                      : board
                        ? 'File a clip here from its detail view (Board), or on your Mac.'
                        : pinnedOnly
                          ? 'Pin a clip from its detail view and it will live here.'
                          : snippetsOnly
                            ? 'Mark a text or link clip as a snippet from its detail view, write {placeholders} into it, and it will live here.'
                            : 'Copy something anywhere, then tap Save current clipboard below. Clips from your Mac appear here too once sync is on there (Settings → Account).'}
                  </ThemedText>
                </View>
              )
            }
          />
        )}

        <View style={styles.captureBar}>
          {note ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              {note}
            </ThemedText>
          ) : null}
          <Pressable
            onPress={capture}
            disabled={capturing}
            style={({ pressed }) => [
              styles.captureButton,
              { backgroundColor: theme.primary },
              (pressed || capturing) && styles.pressed,
            ]}>
            {capturing ? (
              <ActivityIndicator color={theme.onPrimary} />
            ) : (
              <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
                ＋ Save current clipboard
              </ThemedText>
            )}
          </Pressable>
        </View>
      </SafeAreaView>

      <ClipDetail
        clip={selected}
        tokens={tokens}
        boards={boards}
        onMutate={mutateSelected}
        onClose={() => setSelected(null)}
      />
    </ThemedView>
  );
}

function SummaryCard({
  color,
  count,
  label,
  active,
  onPress,
}: {
  color: string;
  count: number;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={onPress} style={styles.cardPressable}>
      <View style={[styles.card, { backgroundColor: color }, active && styles.cardActive]}>
        <ThemedText style={[styles.cardCount, { color: theme.onPrimary }]}>{count}</ThemedText>
        <ThemedText style={[styles.cardLabel, { color: theme.onPrimary }]}>{label}</ThemedText>
      </View>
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
  searchWrap: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 14,
    paddingHorizontal: Spacing.three - 4,
    height: 44,
    gap: Spacing.two,
  },
  searchInput: { flex: 1, fontSize: 15, height: '100%', fontFamily: Fonts.sans },
  cards: {
    flexDirection: 'row',
    gap: 9,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three - 2,
  },
  cardPressable: { flex: 1 },
  card: { borderRadius: 16, minHeight: 64, paddingVertical: 11, paddingHorizontal: 12 },
  cardActive: { borderWidth: 2, borderColor: CardActiveRing },
  cardCount: { fontSize: 19, fontWeight: '800', lineHeight: 21 },
  cardLabel: { fontSize: 11.5, fontWeight: '700', opacity: 0.92 },
  boardBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.two,
  },
  boardBarLabel: { flex: 1 },
  captureBar: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.two,
    gap: Spacing.one,
  },
  captureButton: {
    borderRadius: 16,
    minHeight: 52,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  note: { textAlign: 'center' },
  pressed: { opacity: 0.75 },
  error: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  grid: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three,
    gap: Spacing.two,
    flexGrow: 1,
  },
  row: { gap: Spacing.two },
  boardsList: { paddingHorizontal: Spacing.three, gap: Spacing.two, paddingBottom: Spacing.three },
  boardRowItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingVertical: Spacing.two,
  },
  boardCover: {
    width: 44,
    height: 44,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boardRowText: { flex: 1, gap: 2 },
  newBoardLink: { paddingVertical: Spacing.two },
  newBoardRow: { flexDirection: 'row', gap: Spacing.two, alignItems: 'center', paddingVertical: Spacing.two },
  newBoardInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    fontFamily: Fonts.sans,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
  },
  newBoardButton: {
    backgroundColor: BRAND_ACCENT,
    borderRadius: 10,
    paddingHorizontal: Spacing.three,
    paddingVertical: 10,
    alignItems: 'center',
  },
  boardsNote: { lineHeight: 18, paddingTop: Spacing.one },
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
