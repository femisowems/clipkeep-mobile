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
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useShareIntent } from 'expo-share-intent';

import { ClipActions } from '@/components/clip-actions';
import { ClipDetail, type ClipPatch } from '@/components/clip-detail';
import { ClipTile } from '@/components/clip-tile';
import { PrivateRoom } from '@/components/private-room';
import { ProtectedBand } from '@/components/protected-band';
import { ProtectedDrawer } from '@/components/protected-drawer';
import { SensitiveRoom } from '@/components/sensitive-room';
import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BoardCoverColors, CardActiveRing, CardColors, FontFamilies, Fonts, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { presignDownload, pullAll, pushPending } from '@/lib/api';
import { setScreenCaptureBlocked } from '@/lib/biometrics';
import {
  captureClipboard,
  captureSharedImage,
  captureSharedText,
  captureSharedVideo,
} from '@/lib/capture';
import {
  addExtraBoard,
  countPendingProtectedPush,
  countPendingPush,
  countPinned,
  countRoomClips,
  enforceHistoryLimit,
  enforceSensitiveExpiry,
  getClipRoom,
  getHistoryLimit,
  getProtectedDrawerHintSeen,
  getSwipePrivateHintSeen,
  getSyncEnabled,
  getWifiOnlySync,
  listBoards,
  listClips,
  listExtraBoards,
  listRoomClips,
  mutateClip,
  setProtectedDrawerHintSeen,
  setSwipePrivateHintSeen,
  type BoardCount,
  type ClipRoom,
} from '@/lib/db';
import { relativeTime } from '@/lib/format';
import { subscribeConnectionChanges } from '@/lib/network';
import { materializeProtectedClips } from '@/lib/protected-sync';
import { getStoredVaultKey } from '@/lib/vault-store';
import { useSession } from '@/lib/session';
import { isVideoClip, type LocalClip } from '@/lib/types';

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
    isVideoClip(clip)
      ? [clip.video.name, clip.sourceApp, clip.board]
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
  const [clips, setClips] = useState<LocalClip[]>([]);
  const [boards, setBoards] = useState<BoardCount[]>([]);
  const [pinnedCount, setPinnedCount] = useState(0);
  const [board, setBoard] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [snippetsOnly, setSnippetsOnly] = useState(false);
  const [view, setView] = useState<'grid' | 'boards'>('grid');
  // Protected navigation (Variation B, Dec 10, 2026): the
  // rooms live in a full-width drawer pulled from the right
  // edge (or opened by tapping the Protected band), over a
  // Gallery that parallaxes back underneath. `progress`
  // drives both surfaces from the one gesture.
  const [protectedOpen, setProtectedOpen] = useState(false);
  const [protectedRoom, setProtectedRoom] = useState<ClipRoom>('sensitive');
  const [protectedDrawerMounted, setProtectedDrawerMounted] = useState(false);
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
  const openProtected = useCallback(
    (room?: ClipRoom) => {
      if (room) setProtectedRoom(room);
      setProtectedDrawerMounted(true);
      setProtectedOpen(true);
      if (showProtectedDrawerHint) {
        setShowProtectedDrawerHint(false);
        void setProtectedDrawerHintSeen(true);
      }
    },
    [showProtectedDrawerHint],
  );
  const closeProtected = useCallback(() => setProtectedOpen(false), []);
  // Protected rooms (Dec 10, 2026): the band's counts and the
  // rooms' clip lists. Room clips are loaded separately from
  // the open library — listClips never returns them.
  const [sensitiveClips, setSensitiveClips] = useState<LocalClip[]>([]);
  const [privateClips, setPrivateClips] = useState<LocalClip[]>([]);
  const [sensitiveCount, setSensitiveCount] = useState(0);
  const [privateCount, setPrivateCount] = useState(0);
  // The private-save arm (swipe the capture button right):
  // one-shot — the next clipboard save is born into a
  // Protected room.
  const [privateNextSave, setPrivateNextSave] = useState(false);
  // The swipe hint under the capture button retires after
  // the first successful arm; the chevrons on the button
  // itself stay as the standing affordance.
  const [showSwipeHint, setShowSwipeHint] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void getSwipePrivateHintSeen().then((seen) => {
      if (!cancelled) setShowSwipeHint(!seen);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const armPrivateSave = () => {
    setPrivateNextSave(true);
    if (showSwipeHint) {
      setShowSwipeHint(false);
      void setSwipePrivateHintSeen(true);
    }
  };
  // The room of the clip in the detail / actions surfaces
  // (a store column, read on open).
  const [selectedRoom, setSelectedRoom] = useState<ClipRoom | null>(null);
  const [actionsRoom, setActionsRoom] = useState<ClipRoom | null>(null);
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [selected, setSelected] = useState<LocalClip | null>(null);
  const [actionsClip, setActionsClip] = useState<LocalClip | null>(null);
  // Settings state the Gallery reflects: the Sync master
  // toggle (the pill gains its "Sync off" state).
  const [syncOff, setSyncOff] = useState(false);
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
  }, []);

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

  /** Vault unlocked: open any sealed room rows with the key
   *  (fetching sealed image bytes by their ciphertext address)
   *  and reload, so the room the user just entered renders its
   *  contents. Failures stay sealed and masked — never open. */
  const handleUnlocked = useCallback(async () => {
    try {
      const key = await getStoredVaultKey();
      if (key) {
        await materializeProtectedClips(key, {
          upload: async () => {
            // Materialization never uploads.
          },
          download: async (sha256Hex, ext) => {
            const presign = await presignDownload(sha256Hex, ext, tokens);
            if (!presign.exists || !presign.downloadUrl) return null;
            const res = await fetch(presign.downloadUrl);
            return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
          },
        });
      }
    } catch {
      // A failed materialization leaves rows sealed; the room
      // still opens and shows them masked.
    }
    await reload();
  }, [tokens, reload]);

  /** Open the detail / actions surfaces with the clip's room
   *  resolved (the room is a store column, not a field). */
  const openDetail = useCallback((clip: LocalClip) => {
    setSelected(clip);
    void getClipRoom(clip.id).then(setSelectedRoom);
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
      const summary = await pushPending(tokens);
      await pullAll(tokens);
      // Retention runs after the pull, when the count sees
      // the full library; tombstones it creates push in the
      // same pass. (With sync off both sync calls no-op and
      // the trim still applies locally.)
      const trimmed = await enforceHistoryLimit(await getHistoryLimit());
      if (trimmed > 0) await pushPending(tokens);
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

  // The mockup's sync pill is a button ("Tap to sync now").
  const tapSync = useCallback(() => {
    if (syncOff) {
      setNote('Sync is off — turn it on in Settings → Sync.');
      return;
    }
    if (!syncing) void sync();
  }, [syncing, sync, syncOff]);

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
    const protect = privateNextSave;
    setPrivateNextSave(false);
    const result = await captureClipboard({ protect });
    if (result.status === 'saved') {
      if (result.room) {
        // A protected save doesn't land in the open grid — it
        // lands in its room. Say where it went; don't flash a
        // tile that isn't there.
        await reload();
        const ok = await doSync();
        setNote(
          result.room === 'sensitive'
            ? ok
              ? 'Saved to your Sensitive room — synced encrypted ✓'
              : 'Saved to your Sensitive room — will sync encrypted.'
            : ok
              ? 'Saved privately to your Vault — synced encrypted ✓'
              : 'Saved privately to your Vault.',
        );
      } else {
        // Mockup capture behaviour: the new clip lands at the top
        // of the grid, highlighted — filters and search reset so
        // it's actually there to be seen, flashing. (Inline rather
        // than clearFilters(), which is declared further down.)
        setBoard(null);
        setPinnedOnly(false);
        setSnippetsOnly(false);
        setQuery('');
        setView('grid');
        setProtectedOpen(false);
        await reload();
        setFreshId(result.clip.id);
        listRef.current?.scrollToOffset({ offset: 0, animated: true });
        const ok = await doSync();
        setNote(
          ok ? 'Saved and synced ✓' : 'Saved on this phone — will sync when you reconnect.',
        );
      }
    } else if (result.status === 'duplicate') {
      setNote("That's already your newest clip.");
    } else if (result.status === 'excluded') {
      setNote(result.message);
    } else if (result.status === 'empty') {
      setNote('Nothing to save — copy something first, then tap Save.');
    } else {
      setNote(result.message);
    }
    setCapturing(false);
  }, [reload, doSync, privateNextSave]);

  // The Quick Settings tile lands here as clipkeep://capture
  // (mapped in +native-intent): the tile tap opens the app and
  // the app — now focused, so the clipboard is readable — saves
  // the current clipboard, exactly like tapping Save. The ref
  // keeps a remount with the same param from capturing twice.
  const searchParams = useLocalSearchParams<{ capture?: string }>();
  const tileCaptureHandled = useRef(false);
  useEffect(() => {
    if (searchParams.capture !== '1' || tileCaptureHandled.current) return;
    tileCaptureHandled.current = true;
    router.setParams({ capture: '' });
    void capture();
  }, [searchParams.capture, capture]);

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
  // note is set (see displayNote below), so a dead share is
  // never silent.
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
      } else if (imageFiles.length > 0 || videoFiles.length > 0) {
        let savedClipId: string | null = null;
        let savedImages = 0;
        let savedVideos = 0;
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
        const savedCount = savedImages + savedVideos;
        if (savedClipId) await landOnClip(savedClipId);
        if (savedCount > 0) {
          const ok = await doSync();
          if (savedVideos > 0 && savedImages === 0) {
            // Videos never sync — the note says so plainly
            // instead of borrowing the synced wording.
            setNote(
              savedVideos > 1
                ? `${savedVideos} shared videos saved on this phone — videos don't sync.`
                : "Shared video saved on this phone — videos don't sync.",
            );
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
            videoFiles.length > 0 && imageFiles.length === 0
              ? 'That shared video is already your newest clip.'
              : 'That shared image is already your newest clip.',
          );
        } else if (failure) {
          setNote(failure);
        } else {
          setNote("That shared media didn't contain anything ClipKeep can save.");
        }
      } else {
        setNote("Couldn't read that share — ClipKeep can save text, links, images, and videos.");
      }
    })();
  }, [hasShareIntent, shareIntent, resetShareIntent, reload, doSync]);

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
    () => clips.filter((clip) => !isVideoClip(clip) && clip.isSnippet === true).length,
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

  const visible = useMemo(() => {
    let out = clips;
    if (board) out = out.filter((clip) => clip.board === board);
    if (pinnedOnly) out = out.filter((clip) => clip.pinned);
    if (snippetsOnly) out = out.filter((clip) => !isVideoClip(clip) && clip.isSnippet === true);
    const q = query.trim().toLowerCase();
    if (q) out = out.filter((clip) => matchesQuery(clip, q));
    return out;
  }, [clips, board, pinnedOnly, snippetsOnly, query]);

  const searching = query.trim().length > 0;

  // What the capture bar shows: the latest action note, or —
  // while none is set — a share the native side rejected (the
  // share hook's error), so a dead share is never silent.
  const displayNote =
    note ?? (shareError ? `Couldn't read that share. ${shareError}` : null);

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
            <Pressable
              onPress={() => router.navigate('/settings')}
              hitSlop={6}
              style={[
                styles.gearButton,
                { backgroundColor: theme.surface, borderColor: theme.border },
              ]}>
              <SymbolView
                name={{ ios: 'gearshape', android: 'settings', web: 'settings' }}
                size={19}
                tintColor={theme.accentSoft}
              />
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

        {!searchFocused && !searching ? (
          <ProtectedBand
            sensitiveCount={sensitiveCount}
            privateCount={privateCount}
            onOpen={openProtected}
          />
        ) : null}

        {(board || pinnedOnly || snippetsOnly) && view === 'grid' ? (
          <View style={styles.boardBar}>
            <Pressable onPress={clearFilters} hitSlop={10}>
              <ThemedText type="smallBold" themeColor="textSecondary">
                ‹
              </ThemedText>
            </Pressable>
            <ThemedText type="smallBold" numberOfLines={1} style={styles.boardBarLabel}>
              {board ? board : pinnedOnly ? 'Pinned' : 'Snippets'}
              {'  '}
              <ThemedText type="small" themeColor="textSecondary">
                · {visible.length} {visible.length === 1 ? 'clip' : 'clips'}
              </ThemedText>
            </ThemedText>
            <Pressable onPress={clearFilters} hitSlop={10}>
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
          {displayNote ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              {displayNote}
            </ThemedText>
          ) : null}
          <SwipeSaveButton
            armed={privateNextSave}
            capturing={capturing}
            onArm={armPrivateSave}
            onDisarm={() => setPrivateNextSave(false)}
            onSave={capture}
          />
          {showSwipeHint && !privateNextSave ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              Swipe the button right for private — the next save lands in your Vault.
            </ThemedText>
          ) : null}
        </View>
      </AnimatedSafeAreaView>

      <ProtectedDrawer
        open={protectedOpen}
        mounted={protectedDrawerMounted}
        room={protectedRoom}
        onRoomChange={setProtectedRoom}
        onOpen={() => openProtected()}
        onClose={closeProtected}
        progress={protectedDrawerProgress}
        sensitiveCount={sensitiveCount}
        privateCount={privateCount}
        showHint={showProtectedDrawerHint}
        backEnabled={!selected && !actionsClip}
        onMountedChange={setProtectedDrawerMounted}>
        {protectedRoom === 'sensitive' ? (
          <SensitiveRoom
            clips={sensitiveClips}
            onBack={closeProtected}
            onOpen={openDetail}
            onMutate={mutateClipFor}
            onUnlocked={handleUnlocked}
            showHeader={false}
          />
        ) : (
          <PrivateRoom
            clips={privateClips}
            tokens={tokens}
            onBack={closeProtected}
            onOpen={openDetail}
            onActions={openActions}
            onUnlocked={handleUnlocked}
            showHeader={false}
          />
        )}
      </ProtectedDrawer>

      <ClipDetail
        clip={selected}
        tokens={tokens}
        boards={boards}
        onMutate={mutateSelected}
        onClose={() => setSelected(null)}
        room={selectedRoom}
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

/**
 * The capture button (Variation D, Dec 10, 2026): swipe
 * right to arm a private save — the button transforms into
 * the vault-styled "Save to Private" and a tap confirms.
 * Swipe back or tap the dismiss control to disarm.
 * Swipe-to-arm, tap-to-confirm: an accidental swipe alone
 * never saves anything. Built-in responder props only —
 * no new native dependency, so this ships by OTA.
 */
const SWIPE_ARM_THRESHOLD = 72;

function SwipeSaveButton({
  armed,
  capturing,
  onArm,
  onDisarm,
  onSave,
}: {
  armed: boolean;
  capturing: boolean;
  onArm: () => void;
  onDisarm: () => void;
  onSave: () => void;
}) {
  const theme = useTheme();
  const [translateX] = useState(() => new Animated.Value(0));
  const [willToggle, setWillToggle] = useState(false);
  // A drag must never double-fire as the tap that follows it.
  const suppressTapUntil = useRef(0);

  const springBack = () => {
    setWillToggle(false);
    Animated.spring(translateX, {
      toValue: 0,
      useNativeDriver: true,
      bounciness: 6,
      speed: 18,
    }).start();
  };
  const shouldSwipe = (dx: number, dy: number) =>
    !capturing && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4;
  const swipeMove = (dx: number) => {
    // Progress toward toggling: right when idle (arm), left
    // when armed (disarm). Past the threshold the button
    // resists, so the arm point is felt in the drag as well
    // as seen in the label.
    const direction = armed ? -1 : 1;
    const progress = dx * direction;
    const capped =
      progress > SWIPE_ARM_THRESHOLD
        ? SWIPE_ARM_THRESHOLD + Math.min(28, (progress - SWIPE_ARM_THRESHOLD) * 0.25)
        : Math.max(progress, -24);
    translateX.setValue(capped * direction);
    const will = progress >= SWIPE_ARM_THRESHOLD;
    if (will !== willToggle) setWillToggle(will);
  };
  const swipeRelease = (dx: number) => {
    if (Math.abs(dx) > 12) {
      suppressTapUntil.current = Date.now() + 350;
    }
    const progress = dx * (armed ? -1 : 1);
    if (progress >= SWIPE_ARM_THRESHOLD) {
      if (armed) onDisarm();
      else onArm();
    }
    springBack();
  };

  // Raw responder props rather than PanResponder: the drag
  // distance is just pageX from the touch start, and this
  // keeps the gesture on the same View that renders the
  // track. We only claim the responder once the drag is
  // clearly horizontal, so taps still land on the button.
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const dragDx = (pageX: number) => pageX - (touchStart.current?.x ?? pageX);
  const responderProps = {
    onTouchStart: (event: { nativeEvent: { pageX: number; pageY: number } }) => {
      touchStart.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
    },
    onMoveShouldSetResponder: (event: { nativeEvent: { pageX: number; pageY: number } }) =>
      shouldSwipe(
        dragDx(event.nativeEvent.pageX),
        event.nativeEvent.pageY - (touchStart.current?.y ?? event.nativeEvent.pageY),
      ),
    onResponderGrant: () => {
      translateX.stopAnimation();
    },
    onResponderMove: (event: { nativeEvent: { pageX: number } }) => {
      swipeMove(dragDx(event.nativeEvent.pageX));
    },
    onResponderRelease: (event: { nativeEvent: { pageX: number } }) => {
      swipeRelease(dragDx(event.nativeEvent.pageX));
      touchStart.current = null;
    },
    onResponderTerminate: () => {
      springBack();
      touchStart.current = null;
    },
    onResponderTerminationRequest: () => false,
  };

  const handlePress = () => {
    if (Date.now() < suppressTapUntil.current) return;
    onSave();
  };

  return (
    <View style={styles.swipeWrap} {...responderProps}>
      <View
        style={[
          styles.swipeTrack,
          armed ? styles.swipeTrackEnd : styles.swipeTrackStart,
          { backgroundColor: theme.badgeBg },
        ]}>
        <SymbolView
          name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
          size={14}
          tintColor={theme.primary}
        />
        <ThemedText type="smallBold" style={{ color: theme.primary }}>
          {armed ? 'Cancel' : 'Private'}
        </ThemedText>
      </View>
      <Animated.View style={{ transform: [{ translateX }] }}>
        <Pressable
          onPress={handlePress}
          disabled={capturing}
          accessibilityRole="button"
          accessibilityLabel={armed ? 'Save to Private' : 'Save current clipboard'}
          accessibilityHint={
            armed
              ? 'Saves the current clipboard into your Private room. Swipe left on this button to cancel.'
              : 'Swipe right on this button to arm a private save, or use the Save privately action.'
          }
          accessibilityActions={
            armed
              ? [{ name: 'disarmPrivateSave', label: 'Cancel private save' }]
              : [{ name: 'armPrivateSave', label: 'Save privately' }]
          }
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'armPrivateSave') onArm();
            else if (event.nativeEvent.actionName === 'disarmPrivateSave') onDisarm();
          }}
          style={({ pressed }) => [
            styles.captureButton,
            {
              backgroundColor: armed || willToggle ? theme.primaryDark : theme.primary,
              shadowColor: theme.primary,
            },
            (pressed || capturing) && styles.pressed,
          ]}>
          {capturing ? (
            <ActivityIndicator color={theme.onPrimary} />
          ) : (
            <View style={styles.captureLabelRow}>
              {armed ? (
                <SymbolView
                  name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                  size={15}
                  tintColor={theme.onPrimary}
                />
              ) : null}
              <ThemedText style={[styles.captureLabelText, { color: theme.onPrimary }]}>
                {armed
                  ? willToggle
                    ? 'Release to cancel'
                    : 'Save to Private'
                  : willToggle
                    ? 'Release to arm private save'
                    : '＋ Save current clipboard'}
              </ThemedText>
            </View>
          )}
          {!armed && !capturing && !willToggle ? (
            <View style={styles.swipeHintChevrons}>
              <SymbolView
                name={{ ios: 'lock.open', android: 'lock_open', web: 'lock_open' }}
                size={13}
                tintColor={theme.onPrimary}
              />
              <SymbolView
                name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                size={12}
                tintColor={theme.onPrimary}
              />
              <View style={styles.swipeHintChevronOverlap}>
                <SymbolView
                  name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                  size={12}
                  tintColor={theme.onPrimary}
                />
              </View>
            </View>
          ) : null}
        </Pressable>
        {armed && !capturing ? (
          <Pressable
            onPress={onDisarm}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Cancel private save"
            style={styles.swipeDismiss}>
            <SymbolView
              name={{ ios: 'xmark', android: 'close', web: 'close' }}
              size={13}
              tintColor={theme.onPrimary}
            />
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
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
  gearButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boardsHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  boardsTitle: { fontSize: 16, fontWeight: '800', flex: 1 },
  sectionLabel: { fontSize: 12, fontWeight: '800', letterSpacing: 0.6, marginTop: Spacing.one },
  searchWrap: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  searchBar: {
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
    paddingHorizontal: 48,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 18,
    shadowOpacity: 0.32,
    elevation: 6,
  },
  captureLabelText: { fontSize: 15.5, fontWeight: '800' },
  captureLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  swipeWrap: { position: 'relative' },
  swipeTrack: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 18,
  },
  swipeTrackStart: { justifyContent: 'flex-start' },
  swipeTrackEnd: { justifyContent: 'flex-end' },
  swipeHintChevrons: {
    position: 'absolute',
    right: 14,
    top: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    opacity: 0.85,
  },
  swipeHintChevronOverlap: { marginLeft: -7 },
  swipeDismiss: {
    position: 'absolute',
    right: 10,
    top: '50%',
    marginTop: -14,
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  note: { textAlign: 'center' },
  pressed: { opacity: 0.75 },
  error: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  grid: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three,
    gap: 10,
    flexGrow: 1,
  },
  row: { gap: 10 },
  boardsList: { paddingHorizontal: Spacing.three, gap: Spacing.two, paddingBottom: Spacing.three },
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
});
