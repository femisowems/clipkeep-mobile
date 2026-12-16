import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useShareIntent } from 'expo-share-intent';

import { ClipActions } from '@/components/clip-actions';
import { ClipDetail, type ClipPatch } from '@/components/clip-detail';
import { ClipTile } from '@/components/clip-tile';
import {
  FILTER_KINDS,
  KindFilterSheet,
  filterKindOf,
  type FilterKind,
} from '@/components/kind-filter-sheet';
import { PrivateRoom } from '@/components/private-room';
import { ProtectedStrip } from '@/components/protected-band';
import { ProtectedDrawer } from '@/components/protected-drawer';
import { SensitiveRoom } from '@/components/sensitive-room';
import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BoardCoverColors, CardActiveRing, CardColors, FontFamilies, Fonts, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { protectedBlobTransfer, pullAll, pushPending } from '@/lib/api';
import { setScreenCaptureBlocked } from '@/lib/biometrics';
import {
  captureSharedDocument,
  captureSharedImage,
  captureSharedText,
  captureSharedVideo,
} from '@/lib/capture';
import { useCapture } from '@/lib/capture-context';
import { linkEngine } from '@/lib/link/engine';
import {
  addExtraBoard,
  countPendingProtectedPush,
  countPendingPush,
  countPinned,
  countRoomClips,
  EDGE_TAB_DEFAULT_POSITION,
  enforceHistoryLimit,
  enforceSensitiveExpiry,
  getClipRoom,
  getEdgeTabPosition,
  getHistoryLimit,
  getProtectedDrawerHintSeen,
  getSummaryCardStyle,
  getSyncEnabled,
  getWifiOnlySync,
  listBoards,
  listClips,
  listExtraBoards,
  listRoomClips,
  mutateClip,
  setEdgeTabPosition,
  setProtectedDrawerHintSeen,
  type BoardCount,
  type ClipRoom,
  type SummaryCardStyle,
} from '@/lib/db';
import { relativeTime } from '@/lib/format';
import { subscribeConnectionChanges } from '@/lib/network';
import { materializeProtectedClips } from '@/lib/protected-sync';
import { useVault } from '@/lib/vault';
import { getStoredVaultKey } from '@/lib/vault-store';
import { useSession } from '@/lib/session';
import { resolveDocumentType } from '@/lib/document';
import { isLocalOnlyClip, type LocalClip } from '@/lib/types';

/**
 * The Gallery (Design C): header + sync state, search, the three
 * summary cards (All clips / Pinned / Boards), then the tile grid —
 * with the capture button pinned at the bottom. Slice 1 pulled clips
 * in from the cloud; slice 2 added deliberate capture + push; slice 3
 * adds search, the summary cards, the Boards screen and Pinned view,
 * and clip mutations (pin / board / delete) that sync back out.
 * Roadmap #8 adds the fourth summary card: the Snippets filter.
 */

const AnimatedSafeAreaView = Animated.createAnimatedComponent(SafeAreaView);

const CARD_ALL = CardColors.all;
const CARD_PINNED = CardColors.pinned;
const CARD_BOARDS = CardColors.boards;
const CARD_SNIPPETS = CardColors.snippets;
const BOARD_COVER_COLORS = BoardCoverColors;

function coverColors(name: string): [string, string] {
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  return [
    BOARD_COVER_COLORS[sum % BOARD_COVER_COLORS.length],
    BOARD_COVER_COLORS[(sum + 3) % BOARD_COVER_COLORS.length],
  ];
}

function matchesQuery(clip: LocalClip, query: string): boolean {
  // The mockup's search annotation: clip text, link titles,
  // source apps, board, hex (a colour clip's text) and OCR text.
  // A video's searchable text is the name it was shared with.
  const haystack = (
    clip.kind === 'video'
      ? [clip.video.name, clip.sourceApp, clip.board]
      : clip.kind === 'document'
        ? [clip.document.name, clip.sourceApp, clip.board]
        : [clip.text, clip.linkTitle, clip.sourceApp, clip.board, clip.ocrText, clip.file?.name]
  )
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return haystack.includes(query);
}

export default function GalleryScreen() {
  const { tokens } = useSession();
  const theme = useTheme();
  const vault = useVault();
  const [clips, setClips] = useState<LocalClip[]>([]);
  const [boards, setBoards] = useState<BoardCount[]>([]);
  const [pinnedCount, setPinnedCount] = useState(0);
  const [board, setBoard] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [snippetsOnly, setSnippetsOnly] = useState(false);
  const [view, setView] = useState<'grid' | 'boards'>('grid');
  // Protected navigation (Variation B, Dec 10, 2026): the
  // rooms live in a full-width drawer pulled from the right
  // edge (or opened by tapping the Protected strip), over a
  // Gallery that parallaxes back underneath. `progress`
  // drives both surfaces from the one gesture.
  const [protectedOpen, setProtectedOpen] = useState(false);
  // The unlock ask belongs to the Protected page only
  // (Dec 11, 2026, at Femi's request): the Gallery tab
  // stays mounted behind Settings, so an open drawer alone
  // is not "on the Protected page" — a relock or
  // background/foreground cycle while in Settings must
  // re-lock silently, not pop the fingerprint prompt over
  // Settings. Gate presentation therefore also requires
  // Gallery focus; returning to the still-open drawer is
  // a fresh presentation and asks there.
  const [galleryFocused, setGalleryFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setGalleryFocused(true);
      return () => setGalleryFocused(false);
    }, []),
  );
  const [protectedRoom, setProtectedRoom] = useState<ClipRoom>('sensitive');
  const [protectedDrawerMounted, setProtectedDrawerMounted] = useState(false);
  // Bumped on every drawer open, close, and mount, and used
  // as the room's key: each transition mounts a fresh
  // room/gate, so a typed (or eye-revealed) PIN can never
  // survive a lock/reopen cycle. Open-only bumping was not
  // enough (Dec 10, 2026 — Femi: PIN still there after lock
  // & reopen): an edge-tab pull mounts the drawer children
  // on gesture grant, before the release threshold calls
  // onOpen, and a pull that interrupts the close spring
  // stops it before its unmount callback fires — so the
  // pre-close gate instance, PIN and all, slid back in
  // under the same key. Bumping on close clears the gate
  // the moment the drawer locks shut; bumping on mount
  // covers the pull-grant path.
  const [protectedOpenCount, setProtectedOpenCount] = useState(0);
  const [protectedDrawerProgress] = useState(() => new Animated.Value(0));
  const [showProtectedDrawerHint, setShowProtectedDrawerHint] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void getProtectedDrawerHintSeen().then((seen) => {
      if (!cancelled) setShowProtectedDrawerHint(!seen);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // Protected access (Variation A + Settings choice): which
  // Gallery doors show. The choice lives in VaultProvider so
  // a Settings change applies here immediately; 'none'
  // still leaves Settings → Privacy → Open Protected.
  const showProtectedStrip =
    vault.protectedRooms !== 'none' &&
    (vault.protectedAccess === 'both' || vault.protectedAccess === 'strip');
  const showProtectedEdgeTab =
    vault.protectedRooms !== 'none' &&
    (vault.protectedAccess === 'both' || vault.protectedAccess === 'edge');
  // A disabled room never renders: if the chosen room was
  // turned off in Settings, the drawer shows the enabled
  // room instead (its clips stay sealed and untouched).
  const effectiveProtectedRoom: ClipRoom =
    vault.protectedRooms === 'private'
      ? 'private'
      : vault.protectedRooms === 'sensitive'
        ? 'sensitive'
        : protectedRoom;
  // The edge tab's vertical position (fraction of height),
  // dragged along the edge and persisted across launches.
  const [edgeTabPosition, setEdgeTabPositionState] = useState(EDGE_TAB_DEFAULT_POSITION);
  useEffect(() => {
    let cancelled = false;
    void getEdgeTabPosition().then((position) => {
      if (!cancelled) setEdgeTabPositionState(position);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const handleEdgeTabPositionChange = useCallback((fraction: number) => {
    setEdgeTabPositionState(fraction);
    void setEdgeTabPosition(fraction);
  }, []);
  const openProtected = useCallback(
    (room?: ClipRoom) => {
      if (vault.protectedRooms === 'none') return;
      if (room) setProtectedRoom(room);
      setProtectedOpenCount((count) => count + 1);
      setProtectedDrawerMounted(true);
      setProtectedOpen(true);
      if (showProtectedDrawerHint) {
        setShowProtectedDrawerHint(false);
        void setProtectedDrawerHintSeen(true);
      }
    },
    [showProtectedDrawerHint, vault.protectedRooms],
  );
  const closeProtected = useCallback(() => {
    // Fresh gate at close, not just at next open: the typed
    // PIN dies the moment the drawer locks shut, even if
    // the children stay mounted behind it.
    setProtectedOpenCount((count) => count + 1);
    setProtectedOpen(false);
  }, []);
  const handleProtectedMountedChange = useCallback((mounted: boolean) => {
    // An edge-tab pull mounts the children on gesture grant,
    // before onOpen fires — that mount must also be a fresh
    // gate, never the instance from before the last close.
    if (mounted) setProtectedOpenCount((count) => count + 1);
    setProtectedDrawerMounted(mounted);
  }, []);
  // Protected rooms (Dec 10, 2026): the strip's counts and the
  // rooms' clip lists. Room clips are loaded separately from
  // the open library — listClips never returns them.
  const [sensitiveClips, setSensitiveClips] = useState<LocalClip[]>([]);
  const [privateClips, setPrivateClips] = useState<LocalClip[]>([]);
  const [sensitiveCount, setSensitiveCount] = useState(0);
  const [privateCount, setPrivateCount] = useState(0);
  // Capture lives in the integrated bottom bar now
  // (Variation C, Dec 10, 2026) — arm, note, and the
  // capture itself are CaptureProvider state, shared with
  // Settings. The Gallery reacts to capture events below
  // (reload, flash the landed clip).
  const { setNote, capture, registerCaptureHandler } = useCapture();
  // The room of the clip in the detail / actions surfaces
  // (a store column, read on open).
  const [selectedRoom, setSelectedRoom] = useState<ClipRoom | null>(null);
  const [actionsRoom, setActionsRoom] = useState<ClipRoom | null>(null);
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  // Kind filter (Filter Variation B, Dec 10, 2026):
  // session-only Gallery state, ANDed with the summary
  // cards, board, and search. Switching cards or searching
  // keeps it; a landed capture clears it so the new clip
  // is never hidden by its own save.
  const [kindFilter, setKindFilter] = useState<FilterKind[]>([]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<LocalClip | null>(null);
  // The run the detail filmstrip scrubs (Variation D): a
  // snapshot of the list the clip was opened from — Gallery
  // scope (summary card / board / search / kind filter) or a
  // Protected room's clips. Snapshotted at open so mutating
  // the clip (pin, board move) doesn't reshuffle the run
  // mid-scrub; cleared when the detail closes.
  const [detailScope, setDetailScope] = useState<LocalClip[] | null>(null);
  // Latest scope sources for openDetail (declared before the
  // memos that compute them): refreshed every render below.
  const scopeSourcesRef = useRef<{
    visible: LocalClip[];
    sensitive: LocalClip[];
    private: LocalClip[];
  }>({ visible: [], sensitive: [], private: [] });
  const [actionsClip, setActionsClip] = useState<LocalClip | null>(null);
  // Settings state the Gallery reflects: the Sync master
  // toggle (the pill gains its "Sync off" state).
  const [syncOff, setSyncOff] = useState(false);
  // Settings → Appearance: summary cards coloured (solid
  // fills, the shipped look) or transparent (colour carried
  // by count + border). Re-read on focus below so a change
  // in Settings applies the moment the Gallery returns.
  const [cardStyle, setCardStyle] = useState<SummaryCardStyle>('coloured');
  // The clip that just landed (capture or share) — its tile
  // plays the Design C flash. Cleared by the tile when the
  // animation ends, with a timeout backstop below.
  const [freshId, setFreshId] = useState<string | null>(null);
  const listRef = useRef<FlatList<LocalClip>>(null);

  const handleFlashDone = useCallback((id: string) => {
    setFreshId((current) => (current === id ? null : current));
  }, []);

  useEffect(() => {
    if (!freshId) return;
    const timer = setTimeout(() => {
      setFreshId((current) => (current === freshId ? null : current));
    }, 2200);
    return () => clearTimeout(timer);
  }, [freshId]);

  const reload = useCallback(async () => {
    // The Sensitive room's 24h purge runs on every reload —
    // expiry is enforced on the device that notices first,
    // and its tombstone rides the next push.
    await enforceSensitiveExpiry();
    const [
      all,
      boardCounts,
      extras,
      pinned,
      pending,
      pendingProtected,
      enabled,
      sensitive,
      privates,
      sensitiveTotal,
      privateTotal,
      summaryCardStyle,
    ] = await Promise.all([
      listClips(),
      listBoards(),
      listExtraBoards(),
      countPinned(),
      countPendingPush(),
      countPendingProtectedPush(),
      getSyncEnabled(),
      listRoomClips('sensitive'),
      listRoomClips('private'),
      countRoomClips('sensitive'),
      countRoomClips('private'),
      getSummaryCardStyle(),
    ]);
    const known = new Set(boardCounts.map((b) => b.name));
    const merged = [
      ...boardCounts,
      ...extras.filter((name) => !known.has(name)).map((name) => ({ name, count: 0 })),
    ].sort((a, b) => a.name.localeCompare(b.name));
    setClips(all);
    setBoards(merged);
    setPinnedCount(pinned);
    setPendingCount(pending + pendingProtected);
    setSyncOff(!enabled);
    setSensitiveClips(sensitive);
    setPrivateClips(privates);
    setSensitiveCount(sensitiveTotal);
    setPrivateCount(privateTotal);
    setCardStyle(summaryCardStyle);
  }, []);

  // Device linking live rounds: a clip that arrives over
  // the link while the Gallery is open appears without
  // leaving the screen.
  useEffect(() => {
    let lastAppliedAt = linkEngine.getSnapshot().lastAppliedAt;
    return linkEngine.subscribe(() => {
      const next = linkEngine.getSnapshot().lastAppliedAt;
      if (next !== lastAppliedAt) {
        lastAppliedAt = next;
        void reload();
      }
    });
  }, [reload]);

  // Appearance applies immediately: returning to the Gallery
  // from Settings re-reads the summary-card style.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      void getSummaryCardStyle().then((style) => {
        if (!cancelled) setCardStyle(style);
      });
      return () => {
        cancelled = true;
      };
    }, []),
  );

  // Screenshot / screen-recording block while the Protected
  // drawer is open — or even partly pulled in, when room
  // content may already be peeking (best effort; the native
  // module arrives with the next build, and the helper
  // no-ops without it).
  useEffect(() => {
    const inRoom = protectedOpen || protectedDrawerMounted;
    void setScreenCaptureBlocked(inRoom);
    return () => {
      void setScreenCaptureBlocked(false);
    };
  }, [protectedOpen, protectedDrawerMounted]);

  // Relock closes any Protected clip surface above the
  // drawer (Dec 10, 2026): the detail view and actions sheet
  // render outside the rooms, so without this a room clip
  // stayed readable after the 60s idle relock or a
  // background/foreground cycle locked the vault. Adjusted
  // during render (not an effect) so the surface is gone in
  // the same commit that locks.
  const [prevVaultStatus, setPrevVaultStatus] = useState(vault.status);
  if (prevVaultStatus !== vault.status) {
    setPrevVaultStatus(vault.status);
    if (vault.status !== 'unlocked') {
      if (selectedRoom) {
        setSelected(null);
        setSelectedRoom(null);
        setDetailScope(null);
      }
      if (actionsRoom) {
        setActionsClip(null);
        setActionsRoom(null);
      }
    }
  }

  // Large Private-media transfers report byte progress into
  // the capture-bar note (throttled to whole percents), so a
  // 200 MB seal/upload/download reads as progress, not a hang.
  const progressNoteRef = useRef('');
  const reportSyncProgress = useCallback(
    (progress: {
      phase: string;
      name?: string;
      bytesDone: number;
      bytesTotal: number;
    }) => {
      if (progress.bytesTotal <= 0) return;
      const percent = Math.min(
        100,
        Math.floor((progress.bytesDone / progress.bytesTotal) * 100),
      );
      const verb =
        progress.phase === 'sealing'
          ? 'Encrypting'
          : progress.phase === 'uploading'
            ? 'Uploading encrypted'
            : progress.phase === 'downloading'
              ? 'Downloading encrypted'
              : 'Opening';
      const text = `${verb} ${progress.name ?? 'Private clip'} — ${percent}%`;
      if (text !== progressNoteRef.current) {
        progressNoteRef.current = text;
        setNote(text);
      }
    },
    [setNote],
  );

  /** Vault unlocked: open any sealed room rows with the key
   *  (fetching sealed bytes by their ciphertext address —
   *  Private videos/documents stream down and open chunk by
   *  chunk) and reload, so the room the user just entered
   *  renders its contents. Failures stay sealed and masked —
   *  never open; media held by the Wi-Fi-only gate on
   *  cellular stays sealed until Wi-Fi, and says so. */
  const handleUnlocked = useCallback(async () => {
    try {
      const key = await getStoredVaultKey();
      if (key) {
        const opened = await materializeProtectedClips(key, protectedBlobTransfer(tokens), {
          onProgress: reportSyncProgress,
        });
        if (opened.deferred > 0) {
          setNote(
            'Some Private videos/documents are waiting for Wi-Fi to download — unlock again on Wi-Fi to open them.',
          );
        } else if (opened.failed > 0) {
          setNote('Some protected clips couldn’t be opened yet — they stay sealed.');
        }
      }
    } catch {
      // A failed materialization leaves rows sealed; the room
      // still opens and shows them masked.
    }
    await reload();
  }, [tokens, reload, reportSyncProgress, setNote]);

  /** Open the detail / actions surfaces with the clip's room
   *  resolved (the room is a store column, not a field). */
  // Guards the async room lookup below: a slow lookup for a
  // previously-opened clip must never stamp its room onto
  // the clip now on screen (stale Private chrome/blur over
  // a Gallery clip, or vice versa).
  const selectedIdRef = useRef<string | null>(null);

  const openDetail = useCallback((clip: LocalClip) => {
    selectedIdRef.current = clip.id;
    setSelected(clip);
    // Filmstrip run = the list this clip was opened from.
    // Room runs win by membership; everything else is the
    // current Gallery scope.
    const sources = scopeSourcesRef.current;
    const inSensitive = sources.sensitive.some((entry) => entry.id === clip.id);
    const inPrivate = sources.private.some((entry) => entry.id === clip.id);
    setDetailScope(inSensitive ? sources.sensitive : inPrivate ? sources.private : sources.visible);
    // Room is known synchronously from scope membership —
    // set it now instead of leaving the previous clip's
    // room on screen until the store lookup resolves. The
    // lookup still runs as a correction, guarded by id.
    setSelectedRoom(inSensitive ? 'sensitive' : inPrivate ? 'private' : null);
    void getClipRoom(clip.id).then((room) => {
      if (selectedIdRef.current === clip.id) setSelectedRoom(room);
    });
  }, []);

  /** Filmstrip / detail-swipe move: same room, freshest copy
   *  of the clip we have (the snapshot may predate a sync). */
  const selectDetailClip = useCallback((clip: LocalClip) => {
    const sources = scopeSourcesRef.current;
    const fresh =
      sources.visible.find((entry) => entry.id === clip.id) ??
      sources.sensitive.find((entry) => entry.id === clip.id) ??
      sources.private.find((entry) => entry.id === clip.id) ??
      clip;
    selectedIdRef.current = fresh.id;
    setSelected(fresh);
  }, []);
  const openActions = useCallback((clip: LocalClip) => {
    setActionsClip(clip);
    void getClipRoom(clip.id).then(setActionsRoom);
  }, []);

  /** Push local changes, then pull + apply + reload, with no state
   *  writes of its own. Returns false on failure — including a
   *  push pass that left items behind (per-item failures don't
   *  throw), so a "synced ✓" note never overclaims. */
  const doSync = useCallback(async (): Promise<boolean> => {
    try {
      const summary = await pushPending(tokens, { onProgress: reportSyncProgress });
      await pullAll(tokens);
      // Retention runs after the pull, when the count sees
      // the full library; tombstones it creates push in the
      // same pass. (With sync off both sync calls no-op and
      // the trim still applies locally.)
      const trimmed = await enforceHistoryLimit(await getHistoryLimit());
      if (trimmed > 0) await pushPending(tokens, { onProgress: reportSyncProgress });
      await reload();
      return summary.failed === 0;
    } catch {
      return false;
    }
  }, [tokens, reload, reportSyncProgress]);

  const sync = useCallback(async () => {
    setSyncing(true);
    setError(null);
    const ok = await doSync();
    if (!ok) setError('Sync failed. Check your connection and try again.');
    setSyncing(false);
  }, [doSync]);

  // The mockup's sync pill is a button ("Tap to sync now").
  const tapSync = useCallback(() => {
    if (syncOff) {
      setNote('Sync is off — turn it on in Settings → Sync.');
      return;
    }
    if (!syncing) void sync();
  }, [syncing, sync, syncOff, setNote]);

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

  // A capture from the integrated bar (either screen)
  // lands here: reload, and for an open-grid save reset
  // filters/search so the new clip is at the top, flashing
  // — the old capture()'s landing behaviour. A protected
  // save just reloads (counts/rooms); don't flash a tile
  // that isn't in the grid. 'refresh' is the post-sync
  // reload, picking up whatever the pull brought in.
  useEffect(() => {
    registerCaptureHandler((event) => {
      if (event.kind === 'saved' && event.clipId && !event.room) {
        const clipId = event.clipId;
        setError(null);
        setBoard(null);
        setPinnedOnly(false);
        setSnippetsOnly(false);
        setKindFilter([]);
        setQuery('');
        setView('grid');
        setProtectedOpen(false);
        void reload().then(() => {
          setFreshId(clipId);
          listRef.current?.scrollToOffset({ offset: 0, animated: true });
        });
      } else {
        void reload();
      }
    });
    return () => registerCaptureHandler(null);
  }, [registerCaptureHandler, reload]);

  // The Quick Settings tile lands here as clipkeep://capture
  // (mapped in +native-intent): the tile tap opens the app and
  // the app — now focused, so the clipboard is readable — saves
  // the current clipboard, exactly like tapping Save. The ref
  // keeps a remount with the same param from capturing twice.
  const searchParams = useLocalSearchParams<{ capture?: string; protected?: string }>();
  const tileCaptureHandled = useRef(false);
  useEffect(() => {
    if (searchParams.capture !== '1' || tileCaptureHandled.current) return;
    tileCaptureHandled.current = true;
    router.setParams({ capture: '' });
    void capture();
  }, [searchParams.capture, capture]);

  // Settings → Privacy → Open Protected lands here as
  // /?protected=1: the door of last resort when the
  // Protected access choice hides both Gallery doors. The
  // param clears immediately so the row works every time.
  useEffect(() => {
    if (searchParams.protected !== '1') return;
    router.setParams({ protected: '' });
    // Deferred a tick: navigation settles on the Gallery
    // first, then the drawer springs over it.
    const timer = setTimeout(() => openProtected(), 0);
    return () => clearTimeout(timer);
  }, [searchParams.protected, openProtected]);

  // Wi-Fi-only resume: when the connection becomes Wi-Fi and
  // image uploads are waiting on the gate, run a sync pass so
  // the deferred clips go up without the user doing anything.
  const pendingRef = useRef(0);
  useEffect(() => {
    pendingRef.current = pendingCount;
  }, [pendingCount]);
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    (async () => {
      if (!(await getWifiOnlySync())) return;
      if (cancelled) return;
      unsubscribe = subscribeConnectionChanges((kind) => {
        if (kind === 'wifi' && pendingRef.current > 0) void doSync();
      });
    })();
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [doSync]);

  // Share-sheet arrivals (Android intent; a dev-build feature —
  // Expo Go has no share target). Saved through the capture path.
  // Every arrival produces feedback — a share that yields
  // nothing must never be silent (Dec 10, 2026: an Instagram
  // profile share appeared to do nothing at all).
  const {
    hasShareIntent,
    shareIntent,
    resetShareIntent,
    error: shareError,
  } = useShareIntent();
  // Fingerprint of the payload currently being handled — NOT a
  // one-shot latch. The old boolean ref swallowed every share
  // after the first in a session: the Gallery never unmounts,
  // so it never reset, and later shares died with no clip and
  // no note. The fingerprint only stops the same payload being
  // processed twice if the plugin delivers it on two channels;
  // it clears when the intent resets, so a deliberate re-share
  // of the same link is handled (and deduped) normally.
  const shareKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hasShareIntent) shareKeyRef.current = null;
  }, [hasShareIntent]);
  // Native-side rejects (an unresolvable file URI, an action
  // the plugin doesn't handle) surface as the hook's error —
  // it is rendered as the capture-bar note whenever no fresher
  // note is set (see the shareError effect below), so a
  // dead share is never silent.
  useEffect(() => {
    if (!hasShareIntent) return;
    // Prefer the raw text: on Android the plugin extracts
    // webUrl FROM the text, so the text is the fuller payload —
    // a caption wrapped around a link survives whole, and a
    // lone URL still classifies as a link in the funnel. webUrl
    // is the fallback for payloads carrying a URL with no text.
    const sharedText = shareIntent.text ?? shareIntent.webUrl ?? null;
    const mediaFiles = shareIntent.files ?? [];
    const imageFiles = mediaFiles.filter((f) => (f.mimeType ?? '').startsWith('image/'));
    const videoFiles = mediaFiles.filter((f) => (f.mimeType ?? '').startsWith('video/'));
    // Documents route by the curated type table (the same
    // allow-list intake validates against) — a file outside
    // the set never reaches capture, and the share still
    // gets its "couldn't read" note below.
    const documentFiles = mediaFiles.filter(
      (f) =>
        !(f.mimeType ?? '').startsWith('image/') &&
        !(f.mimeType ?? '').startsWith('video/') &&
        resolveDocumentType(f.mimeType, f.fileName) !== null,
    );
    const shareKey =
      sharedText ??
      (mediaFiles.length > 0 ? `files:${mediaFiles.map((f) => f.path).join('|')}` : 'empty');
    if (shareKeyRef.current === shareKey) return;
    shareKeyRef.current = shareKey;
    (async () => {
      resetShareIntent();
      // Land like a clipboard capture: filters reset so the new
      // clip is at the top of the grid, flashing.
      const landOnClip = async (clipId: string) => {
        setKindFilter([]);
        setBoard(null);
        setPinnedOnly(false);
        setSnippetsOnly(false);
        setQuery('');
        setView('grid');
        setProtectedOpen(false);
        await reload();
        setFreshId(clipId);
        listRef.current?.scrollToOffset({ offset: 0, animated: true });
      };
      if (sharedText) {
        const result = await captureSharedText(sharedText);
        if (result.status === 'saved') {
          if (result.room) {
            // A detected secret in a share goes to its room,
            // not the open grid — say where it landed.
            await reload();
            const ok = await doSync();
            setNote(
              ok
                ? 'Shared clip saved to your Sensitive room — synced encrypted ✓'
                : 'Shared clip saved to your Sensitive room.',
            );
          } else {
            await landOnClip(result.clip.id);
            const ok = await doSync();
            setNote(
              ok ? 'Shared clip saved and synced ✓' : 'Shared clip saved on this phone.',
            );
          }
        } else if (result.status === 'duplicate') {
          setNote('That shared clip is already your newest clip.');
        } else if (result.status === 'excluded') {
          setNote(result.message);
        } else if (result.status === 'empty') {
          setNote("That share didn't contain any text ClipKeep can save.");
        } else {
          setNote(result.message);
        }
      } else if (imageFiles.length > 0 || videoFiles.length > 0 || documentFiles.length > 0) {
        let savedClipId: string | null = null;
        let savedImages = 0;
        let savedVideos = 0;
        let savedDocuments = 0;
        let duplicateCount = 0;
        let failure: string | null = null;
        for (const file of imageFiles) {
          const result = await captureSharedImage(file);
          if (result.status === 'saved') {
            savedImages += 1;
            savedClipId = result.clip.id;
          } else if (result.status === 'duplicate') {
            duplicateCount += 1;
          } else if (result.status === 'failed') {
            failure = result.message;
          }
        }
        for (const file of videoFiles) {
          const result = await captureSharedVideo(file);
          if (result.status === 'saved') {
            savedVideos += 1;
            savedClipId = result.clip.id;
          } else if (result.status === 'duplicate') {
            duplicateCount += 1;
          } else if (result.status === 'failed') {
            failure = result.message;
          }
        }
        for (const file of documentFiles) {
          const result = await captureSharedDocument(file);
          if (result.status === 'saved') {
            savedDocuments += 1;
            savedClipId = result.clip.id;
          } else if (result.status === 'duplicate') {
            duplicateCount += 1;
          } else if (result.status === 'failed') {
            failure = result.message;
          }
        }
        const savedCount = savedImages + savedVideos + savedDocuments;
        if (savedClipId) await landOnClip(savedClipId);
        if (savedCount > 0) {
          const ok = await doSync();
          if (savedImages === 0 && savedVideos + savedDocuments > 0) {
            // Open-grid videos/documents are phone-only —
            // the note says so plainly (they sync encrypted
            // from the Private vault) instead of borrowing
            // the synced wording.
            if (savedVideos > 0 && savedDocuments > 0) {
              setNote(
                `${savedVideos + savedDocuments} shared files saved on this phone — they sync only from the Private vault.`,
              );
            } else if (savedVideos > 0) {
              setNote(
                savedVideos > 1
                  ? `${savedVideos} shared videos saved on this phone — videos sync only from the Private vault.`
                  : "Shared video saved on this phone — videos sync only from the Private vault.",
              );
            } else {
              setNote(
                savedDocuments > 1
                  ? `${savedDocuments} shared documents saved on this phone — documents sync only from the Private vault.`
                  : "Shared document saved on this phone — documents sync only from the Private vault.",
              );
            }
          } else if (savedCount > 1) {
            setNote(
              ok
                ? `${savedCount} shared items saved and synced ✓`
                : `${savedCount} shared items saved on this phone.`,
            );
          } else {
            setNote(ok ? 'Shared image saved and synced ✓' : 'Shared image saved on this phone.');
          }
        } else if (duplicateCount > 0) {
          setNote(
            documentFiles.length > 0 && imageFiles.length === 0 && videoFiles.length === 0
              ? 'That shared document is already your newest clip.'
              : videoFiles.length > 0 && imageFiles.length === 0
                ? 'That shared video is already your newest clip.'
                : 'That shared image is already your newest clip.',
          );
        } else if (failure) {
          setNote(failure);
        } else {
          setNote("That shared media didn't contain anything ClipKeep can save.");
        }
      } else {
        setNote(
          "Couldn't read that share — ClipKeep can save text, links, images, videos, and documents (PDF, Office, text).",
        );
      }
    })();
  }, [hasShareIntent, shareIntent, resetShareIntent, reload, doSync, setNote]);

  /** Detail-view mutations: persist locally, refresh the grid, and
   *  push the change out in the background. A delete returns null —
   *  the detail closes. */
  const mutateClipFor = useCallback(
    async (clip: LocalClip, patch: ClipPatch): Promise<LocalClip | null> => {
      const updated = await mutateClip(clip.id, patch);
      setSelected((current) => (current?.id === clip.id ? updated : current));
      await reload();
      void doSync();
      return updated;
    },
    [reload, doSync],
  );

  const mutateSelected = useCallback(
    async (patch: ClipPatch): Promise<LocalClip | null> => {
      if (!selected) return null;
      return mutateClipFor(selected, patch);
    },
    [selected, mutateClipFor],
  );

  const clearFilters = useCallback(() => {
    setBoard(null);
    setPinnedOnly(false);
    setSnippetsOnly(false);
  }, []);

  const toggleKindFilter = useCallback((kind: FilterKind) => {
    setKindFilter((current) =>
      current.includes(kind) ? current.filter((k) => k !== kind) : [...current, kind],
    );
  }, []);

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

  const snippetCount = useMemo(
    () => clips.filter((clip) => !isLocalOnlyClip(clip) && clip.isSnippet === true).length,
    [clips],
  );

  const boardUpdated = useMemo(() => {
    const map = new Map<string, number>();
    for (const clip of clips) {
      if (!clip.board) continue;
      const prev = map.get(clip.board);
      if (prev === undefined || clip.createdAt > prev) map.set(clip.board, clip.createdAt);
    }
    return map;
  }, [clips]);

  // The scope the kind filter counts and narrows: summary
  // card / board / search applied, kind filter not yet.
  // Counts in the filter sheet come from here, so toggling
  // a kind predicts the grid. `clips` is the open library
  // only — Protected-room clips never enter these counts.
  const scoped = useMemo(() => {
    let out = clips;
    if (board) out = out.filter((clip) => clip.board === board);
    if (pinnedOnly) out = out.filter((clip) => clip.pinned);
    if (snippetsOnly) out = out.filter((clip) => !isLocalOnlyClip(clip) && clip.isSnippet === true);
    const q = query.trim().toLowerCase();
    if (q) out = out.filter((clip) => matchesQuery(clip, q));
    return out;
  }, [clips, board, pinnedOnly, snippetsOnly, query]);

  const kindCounts = useMemo(() => {
    const counts: Record<FilterKind, number> = {
      text: 0,
      link: 0,
      image: 0,
      video: 0,
      file: 0,
      color: 0,
    };
    for (const clip of scoped) counts[filterKindOf(clip)] += 1;
    return counts;
  }, [scoped]);

  const visible = useMemo(() => {
    if (kindFilter.length === 0) return scoped;
    return scoped.filter((clip) => kindFilter.includes(filterKindOf(clip)));
  }, [scoped, kindFilter]);

  useEffect(() => {
    scopeSourcesRef.current = { visible, sensitive: sensitiveClips, private: privateClips };
  }, [visible, sensitiveClips, privateClips]);

  const kindFilterLabel = FILTER_KINDS.filter((entry) => kindFilter.includes(entry.kind))
    .map((entry) => entry.label)
    .join(', ');

  const searching = query.trim().length > 0;

  // A share the native side rejected surfaces as the bar
  // note, so a dead share is never silent.
  useEffect(() => {
    if (shareError) setNote(`Couldn't read that share. ${shareError}`);
  }, [shareError, setNote]);

  // The Gallery recedes as the Protected drawer covers it.
  const galleryTranslateX = protectedDrawerProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, -24],
    extrapolate: 'clamp',
  });
  const galleryScale = protectedDrawerProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.965],
    extrapolate: 'clamp',
  });
  const galleryOpacity = protectedDrawerProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.68],
    extrapolate: 'clamp',
  });

  return (
    <ThemedView style={styles.container}>
      <AnimatedSafeAreaView
        accessibilityElementsHidden={protectedOpen}
        importantForAccessibility={protectedOpen ? 'no-hide-descendants' : 'auto'}
        style={[
          styles.safeArea,
          {
            opacity: galleryOpacity,
            transform: [{ translateX: galleryTranslateX }, { scale: galleryScale }],
          },
        ]}
        edges={['top', 'left', 'right']}>
        <View style={styles.header}>
          <View style={styles.brandRow}>
            <Image source={require('@/assets/images/icon.png')} style={styles.logoMark} />
            <ThemedText numberOfLines={1} adjustsFontSizeToFit style={styles.wordmark}>
              Clip
              <Text style={{ color: theme.brand }}>Keep</Text>
            </ThemedText>
          </View>
          <View style={styles.headerRight}>
            <Pressable
              onPress={tapSync}
              style={[
                styles.pill,
                { backgroundColor: theme.pillBg, borderColor: theme.pillBorder },
              ]}>
              {syncing ? (
                <ActivityIndicator size="small" color={theme.pillText} />
              ) : (
                <View
                  style={[
                    styles.pillDot,
                    {
                      backgroundColor: syncOff
                        ? theme.textSecondary
                        : pendingCount > 0
                          ? theme.snippet
                          : theme.pillDot,
                    },
                  ]}
                />
              )}
              <ThemedText style={[styles.pillText, { color: theme.pillText }]}>
                {syncing
                  ? 'Syncing…'
                  : syncOff
                    ? 'Sync off'
                    : pendingCount > 0
                      ? `${pendingCount} to sync`
                      : 'Synced · AWS'}
              </ThemedText>
            </Pressable>
          </View>
        </View>

        <View style={styles.searchWrap}>
          <ThemedView type="backgroundElement" style={[styles.searchBar, { borderColor: theme.border }]}>
            <SymbolView
              name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
              size={16}
              tintColor={theme.textSecondary}
            />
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
              <Pressable
                onPress={() => setQuery('')}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Clear search">
                <ThemedText type="smallBold" themeColor="textSecondary">
                  ✕
                </ThemedText>
              </Pressable>
            ) : null}
          </ThemedView>
          <Pressable
            onPress={() => setFilterOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={
              kindFilter.length > 0
                ? `Filter clips, ${kindFilter.length} ${kindFilter.length === 1 ? 'kind' : 'kinds'} selected`
                : 'Filter clips'
            }
            style={({ pressed }) => [
              styles.filterButton,
              {
                backgroundColor: kindFilter.length > 0 ? theme.badgeBg : theme.surface,
                borderColor: kindFilter.length > 0 ? theme.primary : theme.border,
              },
              pressed && styles.pressed,
            ]}>
            <SymbolView
              name={{
                ios: 'line.3.horizontal.decrease',
                android: 'filter_list',
                web: 'filter_list',
              }}
              size={20}
              tintColor={kindFilter.length > 0 ? theme.accentSoft : theme.textSecondary}
            />
            {kindFilter.length > 0 ? (
              <View style={[styles.filterBadge, { backgroundColor: theme.primary }]}>
                <ThemedText style={[styles.filterBadgeText, { color: theme.onPrimary }]}>
                  {kindFilter.length}
                </ThemedText>
              </View>
            ) : null}
          </Pressable>
        </View>

        {!searchFocused && !searching ? (
          <View style={styles.cards}>
            <SummaryCard
              color={CARD_ALL}
              transparent={cardStyle === 'transparent'}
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
              transparent={cardStyle === 'transparent'}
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
              transparent={cardStyle === 'transparent'}
              count={boards.length}
              label="Boards"
              active={view === 'boards'}
              onPress={() => setView('boards')}
            />
            <SummaryCard
              color={CARD_SNIPPETS}
              transparent={cardStyle === 'transparent'}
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

        {!searchFocused && !searching && showProtectedStrip ? (
          <ProtectedStrip
            sensitiveCount={sensitiveCount}
            privateCount={privateCount}
            onOpen={openProtected}
          />
        ) : null}

        {(board || pinnedOnly || snippetsOnly || kindFilter.length > 0 || searching) &&
        view === 'grid' ? (
          <View style={styles.boardBar}>
            {board || pinnedOnly || snippetsOnly ? (
              <Pressable
                onPress={clearFilters}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Show all clips">
                <ThemedText type="smallBold" themeColor="textSecondary">
                  ‹
                </ThemedText>
              </Pressable>
            ) : null}
            <ThemedText type="smallBold" numberOfLines={1} style={styles.boardBarLabel}>
              {board
                ? board
                : pinnedOnly
                  ? 'Pinned'
                  : snippetsOnly
                    ? 'Snippets'
                    : searching
                      ? 'Search'
                      : 'Filtered'}
              {'  '}
              <ThemedText type="small" themeColor="textSecondary">
                · {visible.length} {visible.length === 1 ? 'clip' : 'clips'}
                {kindFilter.length > 0 ? ` · ${kindFilterLabel}` : ''}
              </ThemedText>
            </ThemedText>
            {kindFilter.length > 0 ? (
              <Pressable
                onPress={() => setKindFilter([])}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Clear kind filter">
                <ThemedText type="smallBold" style={{ color: theme.accentSoft }}>
                  Clear filter
                </ThemedText>
              </Pressable>
            ) : board || pinnedOnly || snippetsOnly ? (
              <Pressable
                onPress={clearFilters}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Show all clips">
                <ThemedText type="smallBold" themeColor="textSecondary">
                  ✕ Show all
                </ThemedText>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {error ? (
          <ThemedText type="small" style={[styles.error, { color: theme.danger }]}>
            {error}
          </ThemedText>
        ) : null}

        {view === 'boards' ? (
          <ScrollView contentContainerStyle={styles.boardsList}>
            <View style={styles.boardsHeader}>
              <Pressable onPress={() => setView('grid')} hitSlop={10}>
                <SymbolView
                  name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }}
                  size={20}
                  tintColor={theme.text}
                />
              </Pressable>
              <ThemedText style={styles.boardsTitle}>Boards</ThemedText>
            </View>
            <ThemedText style={[styles.sectionLabel, { color: theme.textSecondary }]}>
              YOUR BOARDS
            </ThemedText>
            {boards.map((b) => (
              <Pressable key={b.name} onPress={() => openBoard(b.name)}>
                <ThemedView
                  type="surface"
                  style={[styles.boardRowItem, { borderColor: theme.border }]}>
                  <View style={[styles.boardCover, { backgroundColor: coverColors(b.name)[0] }]}>
                    <View
                      style={[styles.boardCoverBottom, { backgroundColor: coverColors(b.name)[1] }]}
                    />
                    <ThemedText style={[styles.boardCoverLetter, { color: theme.onPrimary }]}>
                      {b.name.charAt(0).toUpperCase()}
                    </ThemedText>
                  </View>
                  <View style={styles.boardRowText}>
                    <ThemedText numberOfLines={1} style={styles.boardName}>
                      {b.name}
                    </ThemedText>
                    <ThemedText type="small" themeColor="textSecondary">
                      {b.count} {b.count === 1 ? 'clip' : 'clips'}
                      {boardUpdated.get(b.name)
                        ? ` · updated ${relativeTime(boardUpdated.get(b.name)!)}`
                        : ''}
                    </ThemedText>
                  </View>
                  <ThemedText type="subtitle" themeColor="textSecondary">
                    ›
                  </ThemedText>
                </ThemedView>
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
              <Pressable
                onPress={() => setCreatingBoard(true)}
                style={[styles.newBoardDashed, { borderColor: theme.border }]}>
                <ThemedText type="smallBold" style={{ color: theme.accentSoft }}>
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
            ref={listRef}
            data={visible}
            keyExtractor={(clip) => clip.id}
            numColumns={2}
            columnWrapperStyle={styles.row}
            contentContainerStyle={styles.grid}
            renderItem={({ item }) => (
              <ClipTile
                clip={item}
                tokens={tokens}
                onPress={openDetail}
                onActions={openActions}
                fresh={item.id === freshId}
                onFlashDone={handleFlashDone}
              />
            )}
            refreshControl={<RefreshControl refreshing={syncing} onRefresh={sync} />}
            ListEmptyComponent={
              syncing ? undefined : (
                <View style={styles.empty}>
                  <ThemedText type="subtitle">
                    {kindFilter.length > 0
                      ? 'No clips match this filter'
                      : searching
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
                    {kindFilter.length > 0
                      ? `Nothing here is ${kindFilterLabel.toLowerCase()} in the current view. Clear the filter, or pick different kinds.`
                      : searching
                        ? 'Try a different word — search covers clip text, link titles, source apps, and text inside images.'
                      : board
                        ? 'File a clip here from its detail view (Board), or on your Mac.'
                        : pinnedOnly
                          ? 'Pin a clip from its detail view and it will live here.'
                          : snippetsOnly
                            ? 'Mark a text or link clip as a snippet from its detail view, write {placeholders} into it, and it will live here.'
                            : 'Copy something anywhere, then tap + below to save it — or add a clip by hand. Clips from your Mac appear here too once sync is on there (Settings → Account).'}
                  </ThemedText>
                  {kindFilter.length > 0 ? (
                    <Pressable
                      onPress={() => setKindFilter([])}
                      accessibilityRole="button"
                      accessibilityLabel="Clear kind filter"
                      style={({ pressed }) => [
                        styles.emptyClear,
                        { backgroundColor: theme.primary },
                        pressed && styles.pressed,
                      ]}>
                      <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
                        Clear filter
                      </ThemedText>
                    </Pressable>
                  ) : null}
                </View>
              )
            }
          />
        )}

      </AnimatedSafeAreaView>

      <KindFilterSheet
        visible={filterOpen}
        counts={kindCounts}
        selected={kindFilter}
        onToggle={toggleKindFilter}
        onClear={() => setKindFilter([])}
        onClose={() => setFilterOpen(false)}
      />

      <ProtectedDrawer
        open={protectedOpen}
        mounted={protectedDrawerMounted}
        room={effectiveProtectedRoom}
        onRoomChange={setProtectedRoom}
        onOpen={() => openProtected()}
        onClose={closeProtected}
        progress={protectedDrawerProgress}
        sensitiveCount={sensitiveCount}
        privateCount={privateCount}
        showHint={showProtectedDrawerHint}
        showEdgeTab={showProtectedEdgeTab}
        edgeTabPosition={edgeTabPosition}
        onEdgeTabPositionChange={handleEdgeTabPositionChange}
        backEnabled={!selected && !actionsClip}
        onMountedChange={handleProtectedMountedChange}>
        {effectiveProtectedRoom === 'sensitive' ? (
          <SensitiveRoom
            key={`sensitive-${protectedOpenCount}`}
            clips={sensitiveClips}
            onBack={closeProtected}
            onOpen={openDetail}
            onMutate={mutateClipFor}
            onUnlocked={handleUnlocked}
            showHeader={false}
            gatePresented={protectedOpen && galleryFocused}
          />
        ) : (
          <PrivateRoom
            key={`private-${protectedOpenCount}`}
            clips={privateClips}
            tokens={tokens}
            onBack={closeProtected}
            onOpen={openDetail}
            onActions={openActions}
            onUnlocked={handleUnlocked}
            showHeader={false}
            gatePresented={protectedOpen && galleryFocused}
          />
        )}
      </ProtectedDrawer>

      <ClipDetail
        clip={selected}
        tokens={tokens}
        boards={boards}
        onMutate={mutateSelected}
        onClose={() => {
          selectedIdRef.current = null;
          setSelected(null);
          setSelectedRoom(null);
          setDetailScope(null);
        }}
        room={selectedRoom}
        scope={detailScope ?? undefined}
        onSelectClip={selectDetailClip}
      />

      <ClipActions
        clip={actionsClip}
        boards={boards}
        onMutate={mutateClipFor}
        onClose={() => setActionsClip(null)}
        onFeedback={setNote}
        room={actionsRoom}
      />
    </ThemedView>
  );
}

function SummaryCard({
  color,
  count,
  label,
  active,
  transparent,
  onPress,
}: {
  color: string;
  count: number;
  label: string;
  active: boolean;
  transparent: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  // Transparent (Settings → Appearance): no solid fill — the
  // card colour moves to the count and a hairline border, the
  // label takes the secondary text colour (the card colours
  // don't all hold label-size contrast on both backgrounds),
  // and the active card gains a tinted fill of its own colour
  // plus a full-strength border, so the active filter reads
  // at a glance in either treatment.
  return (
    <Pressable
      onPress={onPress}
      style={styles.cardPressable}
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${count}`}
      accessibilityState={{ selected: active }}>
      <View
        style={[
          styles.card,
          transparent
            ? {
                backgroundColor: active ? `${color}26` : 'transparent',
                borderWidth: active ? 2 : 1,
                borderColor: color,
              }
            : { backgroundColor: color },
          !transparent && active && styles.cardActive,
        ]}>
        <ThemedText
          style={[styles.cardCount, { color: transparent ? color : theme.onPrimary }]}>
          {count}
        </ThemedText>
        <ThemedText
          style={[
            styles.cardLabel,
            { color: transparent ? theme.textSecondary : theme.onPrimary },
          ]}>
          {label}
        </ThemedText>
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
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  logoMark: { width: 22, height: 22, borderRadius: 6 },
  wordmark: { fontFamily: FontFamilies.wordmark, fontSize: 17 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  pillDot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontSize: 11.5, fontWeight: '700' },
  boardsHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  boardsTitle: { fontSize: 16, fontWeight: '800', flex: 1 },
  sectionLabel: { fontSize: 12, fontWeight: '800', letterSpacing: 0.6, marginTop: Spacing.one },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.two,
  },
  filterButton: {
    width: 44,
    height: 44,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBadge: {
    position: 'absolute',
    top: -6,
    right: -6,
    minWidth: 19,
    height: 19,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  filterBadgeText: { fontSize: 11, fontWeight: '800' },
  searchBar: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 14,
    borderWidth: 1,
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
  pressed: { opacity: 0.75 },
  error: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  grid: {
    paddingHorizontal: Spacing.three,
    // Clear of the integrated bar overlay (raised centre
    // action included).
    paddingBottom: 112,
    gap: 10,
    flexGrow: 1,
  },
  row: { gap: 10 },
  boardsList: { paddingHorizontal: Spacing.three, gap: Spacing.two, paddingBottom: 112 },
  boardRowItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  boardCover: {
    width: 48,
    height: 48,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  boardCoverBottom: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '45%' },
  boardCoverLetter: { fontSize: 20, fontWeight: '800' },
  boardName: { fontSize: 15, fontWeight: '800' },
  boardRowText: { flex: 1, gap: 2 },
  newBoardDashed: {
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: 16,
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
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
  emptyClear: {
    borderRadius: 999,
    paddingHorizontal: Spacing.three,
    paddingVertical: 10,
    marginTop: Spacing.two,
  },
});
