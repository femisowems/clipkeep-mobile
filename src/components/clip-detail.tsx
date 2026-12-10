import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { SymbolView } from 'expo-symbols';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BRAND_ACCENT } from '@/components/sign-in';
import { ClipEdit } from '@/components/clip-edit';
import { ClipFilmstrip } from '@/components/clip-filmstrip';
import { SnippetFill } from '@/components/snippet-fill';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { KIND_LABELS } from '@/components/clip-tile';
import { VideoPlayerView } from '@/components/video-player';
import { Fonts, KindColors, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { localImageFile } from '@/lib/capture';
import { getSnippetName, type BoardCount } from '@/lib/db';
import { documentTypeLabel, openDocument } from '@/lib/document';
import { domainOf, formatBytes, formatDuration, isHexColor, relativeTime } from '@/lib/format';
import { askedPlaceholders, autoValues, resolveSnippet } from '@/lib/snippets';
import { isDocumentClip, isLocalOnlyClip, isVideoClip, type LocalClip } from '@/lib/types';
import { useVault, VAULT_COUNTDOWN_VISIBLE_SECONDS } from '@/lib/vault';
import { localVideoUri } from '@/lib/video';

export interface ClipPatch {
  pinned?: boolean;
  board?: string | null;
  deleted?: boolean;
  isSnippet?: boolean;
  text?: string;
  /** Move into a Protected room (or out, with null). The room
   *  is a store column, never a payload field. */
  room?: import('@/lib/db').ClipRoom | null;
}

/**
 * The clip detail view (Design C): a back chevron + kind title +
 * relative time header, the content in a hero card, OCR in its
 * own card, metadata in a divider card, and an icon action bar —
 * Copy / Pin / Board / Delete. An Edit button in the top bar
 * (beside the time) opens a text editor for text/link clips.
 * Every action is a local mutation that the next push carries
 * to the other devices. Delete confirms inline (first tap arms
 * it, second tap deletes). Text and link clips can also be
 * marked as snippets (roadmap #8): a snippet's primary action
 * fills its {placeholders} in — via the fill-in sheet when it
 * asks questions, instantly when it doesn't. The board picker
 * is a bottom sheet over a scrim.
 */
export function ClipDetail({
  clip,
  tokens,
  boards,
  onMutate,
  onClose,
  room = null,
  scope,
  onSelectClip,
}: {
  clip: LocalClip | null;
  tokens: TokenProvider;
  boards: BoardCount[];
  onMutate: (patch: ClipPatch) => Promise<LocalClip | null>;
  onClose: () => void;
  /** The Protected room this clip lives in, if any — a store
   *  column the Gallery reads, never a record field. */
  room?: import('@/lib/db').ClipRoom | null;
  /** The list this clip was opened from (Gallery scope or a
   *  room's run) — the filmstrip's run. Absent or single-clip
   *  scopes render no strip. */
  scope?: LocalClip[];
  /** Move the detail to another clip in the scope (filmstrip
   *  tap/scrub, detail swipe). */
  onSelectClip?: (clip: LocalClip) => void;
}) {
  const theme = useTheme();
  const vault = useVault();
  const [fetched, setFetched] = useState<{ clipId: string; url: string } | null>(null);
  const [copiedClipId, setCopiedClipId] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fillOpen, setFillOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [fullOpen, setFullOpen] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [snippetName, setSnippetName] = useState('');
  const [openNote, setOpenNote] = useState<string | null>(null);

  const imageMeta = clip && !isLocalOnlyClip(clip) ? clip.image : undefined;
  const sha = imageMeta?.sha256;
  const ext = imageMeta ? imageExt(imageMeta.file) : '';
  const clipId = clip?.id;
  const clipKind = clip?.kind;

  // Bytes on this device win — the detail used to insist on
  // the cloud copy and reported "not in the cloud" for photos
  // that were sitting on the phone. Recomputed when the
  // content address changes (the digest migration rewrites
  // it in place).
  const localUri = useMemo(() => {
    if (!sha || clipKind !== 'image') return null;
    try {
      const file = localImageFile(sha, ext);
      return file.exists ? file.uri : null;
    } catch {
      return null;
    }
  }, [sha, ext, clipKind]);

  useEffect(() => {
    if (!clipId || !sha || localUri) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The bytes may still be uploading from another device —
    // re-check a few times instead of sitting on the
    // placeholder until the view is reopened.
    const retryDelaysMs = [4_000, 12_000, 30_000];
    const attempt = (retry: number) => {
      presignDownload(sha, ext, tokens)
        .then((res) => {
          if (cancelled) return;
          if (res.exists && res.downloadUrl) {
            setFetched({ clipId, url: res.downloadUrl });
            return;
          }
          if (retry < retryDelaysMs.length) {
            timer = setTimeout(() => attempt(retry + 1), retryDelaysMs[retry]);
          }
        })
        .catch(() => {
          if (!cancelled && retry < retryDelaysMs.length) {
            timer = setTimeout(() => attempt(retry + 1), retryDelaysMs[retry]);
          }
        });
    };
    attempt(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [clipId, sha, ext, tokens, localUri]);

  // The profile name (Settings) decides whether {myName} makes
  // a snippet ask a question or resolve instantly — read it per
  // clip so the primary action's label matches the sheet.
  useEffect(() => {
    if (!clipId) return;
    let cancelled = false;
    getSnippetName()
      .then((name) => {
        if (!cancelled) setSnippetName(name);
      })
      .catch(() => {
        // No stored name — {myName} asks, as before.
      });
    return () => {
      cancelled = true;
    };
  }, [clipId]);

  // Arm states belong to one clip only — reset when the clip changes
  // (the render-time adjustment pattern, not an effect).
  const [armClipId, setArmClipId] = useState(clipId);
  if (!clipId && fullOpen) setFullOpen(false);
  if (clipId !== armClipId) {
    setArmClipId(clipId);
    setConfirmingDelete(false);
    setPickerOpen(false);
    setFillOpen(false);
    setEditOpen(false);
    setNewBoardName('');
    setOpenNote(null);
    setVideoPlaying(false);
  }

  // Swipe-to-step (Variation D, extended Dec 10, 2026 at
  // Femi's ask): a clear horizontal drag anywhere on the
  // detail — header, hero, meta cards, empty areas — steps
  // to the neighbouring clip in scope, and the same gesture
  // works inside the full-screen viewer. 48pt to commit,
  // rubber-band resistance past either end, snap back
  // otherwise. Raw responder props, capture only once
  // horizontal intent is unambiguous (>18pt and clearly
  // horizontal-dominant), so vertical scrolling, taps and
  // long-press text selection keep working. The filmstrip
  // and action bar sit outside the swipe area and keep
  // their own gestures; the board/edit/snippet sheets are
  // separate modals and are not swipeable. The filmstrip
  // follows the selection on its own.
  const [pageShift] = useState(() => new Animated.Value(0));
  const [fullShift] = useState(() => new Animated.Value(0));
  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const scopeIndex = scope && clipId ? scope.findIndex((entry) => entry.id === clipId) : -1;
  const canStep = !!scope && !!onSelectClip && scopeIndex >= 0 && scope.length > 1;

  const shift = fullOpen ? fullShift : pageShift;
  const stepResponder = {
    // Record the touch origin without stealing the touch:
    // taps, buttons and vertical scrolls proceed untouched
    // until a move proves horizontal intent.
    onStartShouldSetResponderCapture: (event: {
      nativeEvent: { pageX: number; pageY: number };
    }) => {
      swipeStart.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
      // Any touch in a room is activity: reset the idle
      // deadline (which also hides the countdown pill).
      if (room) vault.poke();
      return false;
    },
    onMoveShouldSetResponderCapture: (event: {
      nativeEvent: { pageX: number; pageY: number };
    }) => {
      if (!canStep || !swipeStart.current) return false;
      const dx = event.nativeEvent.pageX - swipeStart.current.x;
      const dy = event.nativeEvent.pageY - swipeStart.current.y;
      return Math.abs(dx) > 18 && Math.abs(dx) > Math.abs(dy) * 1.4;
    },
    onResponderMove: (event: { nativeEvent: { pageX: number } }) => {
      if (!swipeStart.current || !scope) return;
      const dx = event.nativeEvent.pageX - swipeStart.current.x;
      const atStart = scopeIndex <= 0 && dx > 0;
      const atEnd = scopeIndex >= scope.length - 1 && dx < 0;
      shift.setValue(atStart || atEnd ? dx * 0.35 : dx);
    },
    onResponderRelease: (event: { nativeEvent: { pageX: number } }) => {
      const start = swipeStart.current;
      swipeStart.current = null;
      const dx = start ? event.nativeEvent.pageX - start.x : 0;
      const next =
        start && scope && onSelectClip && Math.abs(dx) >= 48
          ? scope[scopeIndex + (dx < 0 ? 1 : -1)]
          : undefined;
      if (!next || !onSelectClip) {
        Animated.spring(shift, {
          toValue: 0,
          useNativeDriver: true,
          speed: 22,
          bounciness: 4,
        }).start();
        return;
      }
      // Commit: reset the shift instantly, before the clip
      // swaps. Springing back while the new clip rendered
      // (the old behaviour) slid the incoming detail over
      // the outgoing one's resting layout — the doubled
      // headers/meta/action bars in Femi's recording. One
      // detail at a time, at rest, no overlap.
      shift.stopAnimation();
      shift.setValue(0);
      if (room) vault.poke();
      onSelectClip(next);
    },
    onResponderTerminate: () => {
      swipeStart.current = null;
      Animated.spring(shift, {
        toValue: 0,
        useNativeDriver: true,
        speed: 22,
        bounciness: 4,
      }).start();
    },
    // Once a horizontal swipe is captured, the vertical
    // ScrollView must not reclaim it mid-gesture.
    onResponderTerminationRequest: () => false,
  };

  // Closing cleans up every transient surface and shift,
  // so returning to the Gallery never leaves detail
  // remnants or a displaced page behind.
  const handleClose = () => {
    pageShift.stopAnimation();
    pageShift.setValue(0);
    fullShift.stopAnimation();
    fullShift.setValue(0);
    swipeStart.current = null;
    setFullOpen(false);
    setPickerOpen(false);
    setFillOpen(false);
    setEditOpen(false);
    onClose();
  };

  // Auto-lock hold (Femi, Dec 10, 2026): while actively
  // interacting with a Protected clip — finger down
  // anywhere on the detail/viewer (scrubbing, swiping,
  // tapping through) or a Private video playing — the
  // vault must not auto-lock. Release restarts the full
  // idle countdown; relock only follows genuine idle.
  const touchHoldRelease = useRef<(() => void) | null>(null);
  const beginTouchHold = () => {
    if (!room || touchHoldRelease.current) return;
    touchHoldRelease.current = vault.holdAutoLock();
  };
  const endTouchHold = () => {
    touchHoldRelease.current?.();
    touchHoldRelease.current = null;
    if (room) vault.poke();
  };
  useEffect(() => {
    if (!room || !videoPlaying) return;
    return vault.holdAutoLock();
  }, [room, videoPlaying, vault]);
  useEffect(
    () => () => {
      touchHoldRelease.current?.();
      touchHoldRelease.current = null;
    },
    [],
  );

  if (!clip) return null;

  const imageUrl = localUri ?? (fetched?.clipId === clip.id ? fetched.url : null);
  const copied = copiedClipId === clip.id;

  const copyText =
    isLocalOnlyClip(clip) || clip.kind === 'file'
      ? null
      : clip.kind === 'image'
        ? (clip.ocrText ?? null)
        : (clip.text ?? null);

  const copy = async () => {
    if (!copyText) return;
    await Clipboard.setStringAsync(copyText);
    setCopiedClipId(clip.id);
  };

  // Snippets (text/link clips only): the primary action fills
  // the template in instead of copying it raw.
  const isSnippetClip =
    !isLocalOnlyClip(clip) &&
    clip.isSnippet === true &&
    (clip.kind === 'text' || clip.kind === 'link') &&
    !!clip.text;
  const snippetAsked =
    isSnippetClip && !isLocalOnlyClip(clip)
      ? askedPlaceholders(clip.text!, snippetName || undefined)
      : [];

  const useSnippet = async () => {
    if (isLocalOnlyClip(clip) || !clip.text) return;
    if (snippetAsked.length > 0) {
      setFillOpen(true);
      return;
    }
    // Nothing to ask — resolve the autos and copy at once. The
    // {clipboard} value is what's on the clipboard now, read
    // before we replace it.
    let current = '';
    try {
      current = (await Clipboard.hasStringAsync()) ? await Clipboard.getStringAsync() : '';
    } catch {
      // No readable clipboard text — {clipboard} resolves empty.
    }
    await Clipboard.setStringAsync(
      resolveSnippet(clip.text, {}, autoValues(current, new Date(), snippetName || undefined)),
    );
    setCopiedClipId(clip.id);
  };

  const chooseBoard = async (board: string | null) => {
    setPickerOpen(false);
    setNewBoardName('');
    await onMutate({ board });
  };

  const createBoard = async () => {
    const name = newBoardName.trim();
    if (!name) return;
    await chooseBoard(name);
  };

  const swatch = clip.kind === 'color' && clip.text && isHexColor(clip.text) ? clip.text.trim() : null;

  return (
    <>
      <Modal visible animationType="none" onRequestClose={handleClose}>
      <ThemedView style={styles.container}>
        <SafeAreaView
          style={styles.safeArea}
          onTouchStart={beginTouchHold}
          onTouchEnd={endTouchHold}
          onTouchCancel={endTouchHold}>
          <Animated.View
            style={[styles.swipeArea, { transform: [{ translateX: pageShift }] }]}
            {...stepResponder}>
          <View style={styles.topBar}>
            <Pressable onPress={handleClose} hitSlop={12} style={styles.backButton}>
              <SymbolView
                name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }}
                size={20}
                tintColor={theme.text}
              />
            </Pressable>
            <ThemedText style={styles.detailTitle}>{KIND_LABELS[clip.kind]}</ThemedText>
            <View style={styles.topBarRight}>
              <ThemedText type="small" themeColor="textSecondary">
                {relativeTime(clip.createdAt)}
              </ThemedText>
              {!isLocalOnlyClip(clip) && (clip.kind === 'text' || clip.kind === 'link') && clip.text ? (
                <Pressable onPress={() => setEditOpen(true)} hitSlop={12}>
                  <ThemedText type="linkPrimary">Edit</ThemedText>
                </Pressable>
              ) : null}
            </View>
          </View>

          {room ? (
            <View style={styles.roomChrome}>
              {room === 'private' && scope && scope.length > 1 && scopeIndex >= 0 ? (
                scope.length <= 24 ? (
                  <View style={styles.segments} accessibilityElementsHidden>
                    {scope.map((entry, index) => (
                      <View
                        key={entry.id}
                        style={[
                          styles.segment,
                          {
                            backgroundColor:
                              index === scopeIndex ? theme.vault : theme.backgroundSelected,
                          },
                        ]}
                      />
                    ))}
                  </View>
                ) : (
                  <View style={[styles.segmentTrack, { backgroundColor: theme.backgroundSelected }]}>
                    <View
                      style={[
                        styles.segmentFill,
                        {
                          backgroundColor: theme.vault,
                          width: `${((scopeIndex + 1) / scope.length) * 100}%`,
                        },
                      ]}
                    />
                  </View>
                )
              ) : null}
              <View style={styles.roomChromeRow}>
                <View
                  style={[
                    styles.roomChip,
                    {
                      backgroundColor: room === 'private' ? theme.vault : theme.backgroundSelected,
                    },
                  ]}>
                  <SymbolView
                    name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                    size={12}
                    tintColor={room === 'private' ? theme.onVault : theme.textSecondary}
                  />
                  <ThemedText
                    style={[
                      styles.roomChipText,
                      { color: room === 'private' ? theme.onVault : theme.textSecondary },
                    ]}>
                    {room === 'private' ? 'Private' : 'Sensitive'}
                  </ThemedText>
                </View>
                <View style={styles.roomChromeSpacer} />
                {room === 'private' &&
                vault.secondsLeft > VAULT_COUNTDOWN_VISIBLE_SECONDS ? (
                  <View style={styles.countdownPlaceholder} />
                ) : (
                <View
                  style={[styles.countdownPill, { backgroundColor: theme.backgroundSelected }]}
                  accessibilityLabel={`Auto-locks in ${vault.secondsLeft} seconds`}>
                  <SymbolView
                    name={{ ios: 'timer', android: 'timer', web: 'timer' }}
                    size={13}
                    tintColor={theme.textSecondary}
                  />
                  <ThemedText style={[styles.countdownText, { color: theme.textSecondary }]}>
                    {vault.secondsLeft}s
                  </ThemedText>
                </View>
                )}
              </View>
            </View>
          ) : null}

          <ScrollView key={clip.id} style={styles.scroll} contentContainerStyle={styles.content}>
            <ThemedView type="surface" style={[styles.heroCard, { borderColor: theme.border }]}>
              {isVideoClip(clip) ? (
                <View>
                  <VideoPlayerView
                    uri={localVideoUri(clip)}
                    style={[styles.videoPlayer, room === 'private' && styles.privateMedia]}
                    onPlayingChange={setVideoPlaying}
                  />
                  <Pressable
                    onPress={() => setFullOpen(true)}
                    hitSlop={10}
                    accessibilityLabel="View video full screen"
                    style={styles.expandButton}>
                    <SymbolView
                      name={{ ios: 'arrow.up.left.and.arrow.down.right', android: 'fullscreen', web: 'fullscreen' }}
                      size={16}
                      tintColor="#FFFFFF"
                    />
                  </Pressable>
                </View>
              ) : clip.kind === 'image' ? (
                imageUrl ? (
                  <Pressable onPress={() => setFullOpen(true)} accessibilityLabel="View image full screen">
                    <Image
                      source={{ uri: imageUrl }}
                      style={[styles.fullImage, room === 'private' && styles.privateMedia]}
                      contentFit="cover"
                      transition={0}
                      recyclingKey={clip.id}
                    />
                  </Pressable>
                ) : (
                  <View style={[styles.imagePlaceholder, { backgroundColor: theme.backgroundElement }]}>
                    <ThemedText type="small" themeColor="textSecondary">
                      {clip.image?.width && clip.image?.height
                        ? `${clip.image.width} × ${clip.image.height} — image bytes not in the cloud`
                        : 'Image bytes not in the cloud'}
                    </ThemedText>
                  </View>
                )
              ) : swatch ? (
                <>
                  <View style={[styles.fullSwatch, { backgroundColor: swatch }]} />
                  <ThemedText style={styles.hexRow}>{swatch.toUpperCase()}</ThemedText>
                </>
              ) : clip.kind === 'link' ? (
                <>
                  {clip.linkTitle ? (
                    <ThemedText style={styles.linkTitle}>{clip.linkTitle}</ThemedText>
                  ) : null}
                  <ThemedText style={[styles.linkDomain, { color: KindColors.link }]}>
                    {domainOf(clip.text ?? '')}
                  </ThemedText>
                  <ThemedText selectable style={styles.body}>
                    {clip.text}
                  </ThemedText>
                </>
              ) : isDocumentClip(clip) ? (
                <>
                  <ThemedText style={styles.body}>{clip.document.name}</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    {documentTypeLabel(clip)} · {formatBytes(clip.document.size)} — saved on
                    this phone. Tap Open to view it in another app.
                  </ThemedText>
                  {openNote ? (
                    <ThemedText type="small" themeColor="textSecondary">
                      {openNote}
                    </ThemedText>
                  ) : null}
                </>
              ) : clip.kind === 'file' && clip.file ? (
                <>
                  <ThemedText style={styles.body}>
                    {clip.file.name} · {formatBytes(clip.file.size)}
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    Files sync as metadata only — the file itself stays on the device that copied it.
                  </ThemedText>
                </>
              ) : clip.text ? (
                <ThemedText selectable style={styles.body}>
                  {clip.text}
                </ThemedText>
              ) : null}
            </ThemedView>

            {clip.kind === 'image' && clip.ocrText ? (
              <ThemedView type="surface" style={[styles.ocrCard, { borderColor: theme.border }]}>
                <ThemedText style={[styles.ocrLabel, { color: KindColors.image }]}>
                  TEXT INSIDE THIS IMAGE
                </ThemedText>
                <ThemedText selectable style={styles.ocrText}>
                  {clip.ocrText}
                </ThemedText>
              </ThemedView>
            ) : null}

            <ThemedView type="surface" style={[styles.metaCard, { borderColor: theme.border }]}>
              <MetaRow label="Copied" value={new Date(clip.createdAt * 1000).toLocaleString()} first />
              {clip.sourceApp ? <MetaRow label="Source" value={clip.sourceApp} /> : null}
              {clip.board ? <MetaRow label="Board" value={clip.board} /> : null}
              {clip.pinned ? <MetaRow label="Pinned" value="Yes" /> : null}
              {!isLocalOnlyClip(clip) && clip.isSnippet ? <MetaRow label="Snippet" value="Yes" /> : null}
              {room === 'sensitive' ? (
                <MetaRow label="Sensitive" value="In the Sensitive room — syncs encrypted" />
              ) : null}
              {room === 'private' ? (
                <MetaRow
                  label="Private"
                  value="In the Private vault — syncs encrypted"
                />
              ) : null}
              {isVideoClip(clip) ? (
                <>
                  <MetaRow label="Size" value={formatBytes(clip.video.size)} />
                  {clip.video.durationMs ? (
                    <MetaRow label="Duration" value={formatDuration(clip.video.durationMs)} />
                  ) : null}
                  <MetaRow
                    label="Storage"
                    value={
                      room === 'private'
                        ? 'Private vault — syncs encrypted, up to 200 MB'
                        : 'On this phone only — videos sync from the Private vault'
                    }
                  />
                </>
              ) : null}
              {isDocumentClip(clip) ? (
                <>
                  <MetaRow label="Type" value={documentTypeLabel(clip)} />
                  <MetaRow label="Size" value={formatBytes(clip.document.size)} />
                  <MetaRow
                    label="Storage"
                    value={
                      room === 'private'
                        ? 'Private vault — syncs encrypted, up to 200 MB'
                        : 'On this phone only — documents sync from the Private vault'
                    }
                  />
                </>
              ) : null}
              {clip.kind === 'link' && clip.text ? (
                <View style={[styles.metaRow, styles.metaDivider, { borderTopColor: theme.border }]}>
                  <Pressable onPress={() => Linking.openURL(clip.text!)} hitSlop={8}>
                    <ThemedText type="linkPrimary">Open link</ThemedText>
                  </Pressable>
                </View>
              ) : null}
            </ThemedView>
          </ScrollView>
          </Animated.View>

          {scope && onSelectClip ? (
            <ClipFilmstrip
              clips={scope}
              currentId={clip.id}
              tokens={tokens}
              room={room}
              onSelect={onSelectClip}
              onInteract={room ? () => vault.poke() : undefined}
            />
          ) : null}

          <View style={styles.actions}>
            {isSnippetClip ? (
              <ActionButton
                icon={
                  snippetAsked.length > 0
                    ? { ios: 'square.and.pencil', android: 'edit', web: 'edit' }
                    : { ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }
                }
                label={copied ? 'Copied ✓' : snippetAsked.length > 0 ? 'Fill in' : 'Copy'}
                tint={theme.primary}
                onPress={useSnippet}
              />
            ) : copyText ? (
              <ActionButton
                icon={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
                label={copied ? 'Copied ✓' : 'Copy'}
                tint={theme.primary}
                onPress={copy}
              />
            ) : isDocumentClip(clip) ? (
              <ActionButton
                icon={{
                  ios: 'arrow.up.forward.app',
                  android: 'open_in_new',
                  web: 'open_in_new',
                }}
                label="Open"
                tint={theme.primary}
                onPress={async () => {
                  const result = await openDocument(clip);
                  setOpenNote(result.status === 'opened' ? null : result.message);
                }}
              />
            ) : (
              <View style={styles.actionPlaceholder} accessibilityElementsHidden />
            )}
            <ActionButton
              icon={{ ios: 'pin', android: 'push_pin', web: 'push_pin' }}
              label={clip.pinned ? 'Unpin' : 'Pin'}
              tint={theme.primary}
              active={clip.pinned}
              onPress={() => onMutate({ pinned: !clip.pinned })}
            />
            {!isLocalOnlyClip(clip) && (clip.kind === 'text' || clip.kind === 'link') && clip.text ? (
              <ActionButton
                icon={{ ios: 'text.quote', android: 'format_quote', web: 'format_quote' }}
                label="Snippet"
                tint={clip.isSnippet ? theme.snippet : theme.primary}
                active={clip.isSnippet}
                activeColor={theme.snippet}
                onPress={() => onMutate({ isSnippet: !clip.isSnippet })}
              />
            ) : (
              <View style={styles.actionPlaceholder} accessibilityElementsHidden />
            )}
            <ActionButton
              icon={{ ios: 'square.grid.2x2', android: 'grid_view', web: 'grid_view' }}
              label="Board"
              tint={theme.primary}
              onPress={() => setPickerOpen(true)}
            />
            {room ? (
              <ActionButton
                icon={{ ios: 'lock.open', android: 'lock_open', web: 'lock_open' }}
                label="Unprotect"
                tint={theme.primary}
                onPress={async () => {
                  await onMutate({ room: null });
                  handleClose();
                }}
              />
            ) : null}
            <Pressable
              onPress={() => {
                if (confirmingDelete) {
                  void onMutate({ deleted: true });
                } else {
                  setConfirmingDelete(true);
                }
              }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderColor: theme.border,
                  backgroundColor: confirmingDelete ? theme.danger : theme.surface,
                },
                pressed && styles.pressed,
              ]}>
              <SymbolView
                name={{ ios: 'trash', android: 'delete', web: 'delete' }}
                size={19}
                tintColor={confirmingDelete ? theme.onPrimary : theme.danger}
              />
              <ThemedText
                type="smallBold"
                numberOfLines={1}
                adjustsFontSizeToFit
                style={[
                  styles.actionLabel,
                  { color: confirmingDelete ? theme.onPrimary : theme.danger },
                ]}>
                {confirmingDelete ? 'Confirm delete' : 'Delete'}
              </ThemedText>
            </Pressable>
          </View>
        </SafeAreaView>
      </ThemedView>

      </Modal>
      <Modal visible={fullOpen} animationType="none" onRequestClose={() => setFullOpen(false)}>
        <View style={styles.fullViewBackdrop}>
          <SafeAreaView
            style={styles.fullSafeArea}
            onTouchStart={beginTouchHold}
            onTouchEnd={endTouchHold}
            onTouchCancel={endTouchHold}>
            <View style={styles.fullTopBar}>
              <Pressable
                onPress={() => setFullOpen(false)}
                hitSlop={12}
                accessibilityLabel="Close full screen"
                style={styles.backButton}>
                <SymbolView
                  name={{ ios: 'xmark', android: 'close', web: 'close' }}
                  size={20}
                  tintColor="#FFFFFF"
                />
              </Pressable>
              <ThemedText style={styles.fullTitle}>
                {KIND_LABELS[clip.kind]}
                {scope && scopeIndex >= 0 ? ` · Clip ${scopeIndex + 1} of ${scope.length}` : ''}
              </ThemedText>
              {room && !(room === 'private' && vault.secondsLeft > VAULT_COUNTDOWN_VISIBLE_SECONDS) ? (
                <View
                  style={[styles.countdownPill, { backgroundColor: theme.backgroundSelected }]}
                  accessibilityLabel={`Auto-locks in ${vault.secondsLeft} seconds`}>
                  <SymbolView
                    name={{ ios: 'timer', android: 'timer', web: 'timer' }}
                    size={13}
                    tintColor={theme.textSecondary}
                  />
                  <ThemedText style={[styles.countdownText, { color: theme.textSecondary }]}>
                    {vault.secondsLeft}s
                  </ThemedText>
                </View>
              ) : (
                <View style={styles.fullTopSpacer} />
              )}
            </View>
            <Animated.View
              key={clip.id}
              style={[styles.fullContent, { transform: [{ translateX: fullShift }] }]}
              {...stepResponder}>
              {isVideoClip(clip) ? (
                // Native controls keep play/pause/seek and
                // their own fullscreen button; a horizontal
                // swipe on the picture steps clips. (Inside
                // the system fullscreen player no JS gesture
                // can reach — use this viewer to swipe.)
                <VideoPlayerView
                  uri={localVideoUri(clip)}
                  style={styles.fullVideo}
                  onPlayingChange={setVideoPlaying}
                />
              ) : clip.kind === 'image' ? (
                <Pressable
                  style={styles.fullTapArea}
                  onPress={() => setFullOpen(false)}
                  accessibilityLabel="Close full screen">
                  {imageUrl ? (
                    <Image
                      source={{ uri: imageUrl }}
                      style={styles.fullViewImage}
                      contentFit="contain"
                      transition={0}
                      recyclingKey={clip.id}
                    />
                  ) : (
                    <ThemedText type="small" themeColor="textSecondary">
                      Image bytes not in the cloud
                    </ThemedText>
                  )}
                </Pressable>
              ) : swatch ? (
                <Pressable
                  style={styles.fullTapArea}
                  onPress={() => setFullOpen(false)}
                  accessibilityLabel="Close full screen">
                  <View style={[styles.fullSwatchView, { backgroundColor: swatch }]} />
                  <ThemedText style={[styles.hexRow, styles.fullHex]}>
                    {swatch.toUpperCase()}
                  </ThemedText>
                </Pressable>
              ) : (
                <ScrollView contentContainerStyle={styles.fullTextContent}>
                  <ThemedText selectable style={[styles.body, styles.fullText]}>
                    {isDocumentClip(clip)
                      ? clip.document.name
                      : clip.kind === 'file' && clip.file
                        ? `${clip.file.name} · ${formatBytes(clip.file.size)}`
                        : (clip.text ?? '')}
                  </ThemedText>
                </ScrollView>
              )}
            </Animated.View>
          </SafeAreaView>
        </View>
      </Modal>
      <Modal visible={pickerOpen} transparent animationType="slide" onRequestClose={() => setPickerOpen(false)}>
        <Pressable style={styles.backdrop} onPress={() => setPickerOpen(false)}>
          <Pressable style={[styles.sheet, { backgroundColor: theme.surface }]} onPress={() => {}}>
            <View style={[styles.grabBar, { backgroundColor: theme.backgroundSelected }]} />
            <ThemedText style={styles.sheetTitle}>Move to board</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Choose a board for this clip
            </ThemedText>
            {boards.map((b) => (
              <BoardRow
                key={b.name}
                label={b.name}
                count={b.count}
                selected={clip.board === b.name}
                onPress={() => chooseBoard(b.name)}
              />
            ))}
            <BoardRow
              label="No board"
              count={null}
              selected={clip.board === null}
              onPress={() => chooseBoard(null)}
            />
            <View style={styles.newBoardRow}>
              <TextInput
                value={newBoardName}
                onChangeText={setNewBoardName}
                placeholder="New board name"
                placeholderTextColor={theme.textSecondary}
                style={[styles.newBoardInput, { color: theme.text, borderColor: theme.border }]}
                returnKeyType="done"
                onSubmitEditing={createBoard}
              />
              <Pressable
                onPress={createBoard}
                style={({ pressed }) => [styles.newBoardButton, pressed && styles.pressed]}>
                <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
                  Add
                </ThemedText>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
      <SnippetFill clip={fillOpen && !isLocalOnlyClip(clip) ? clip : null} onClose={() => setFillOpen(false)} />
      <ClipEdit
        clip={editOpen && !isLocalOnlyClip(clip) ? clip : null}
        onSave={async (text) => {
          await onMutate({ text });
        }}
        onClose={() => setEditOpen(false)}
      />
    </>
  );
}

function ActionButton({
  icon,
  label,
  tint,
  active,
  activeColor,
  onPress,
}: {
  icon: React.ComponentProps<typeof SymbolView>['name'];
  label: string;
  tint: string;
  active?: boolean;
  activeColor?: string;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.actionButton,
        {
          borderColor: active ? (activeColor ?? theme.primary) : theme.border,
          backgroundColor: active ? theme.badgeBg : theme.surface,
        },
        pressed && styles.pressed,
      ]}>
      <SymbolView name={icon} size={19} tintColor={tint} />
      <ThemedText
        type="smallBold"
        numberOfLines={1}
        style={[styles.actionLabel, activeColor && active ? { color: activeColor } : null]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function BoardRow({
  label,
  count,
  selected,
  onPress,
}: {
  label: string;
  count: number | null;
  selected: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.boardRow, pressed && styles.pressed]}>
      <SymbolView
        name={{ ios: 'square.grid.2x2', android: 'grid_view', web: 'grid_view' }}
        size={19}
        tintColor={theme.primary}
      />
      <ThemedText style={styles.boardRowLabel}>{label}</ThemedText>
      {selected ? (
        <SymbolView
          name={{ ios: 'checkmark', android: 'check', web: 'check' }}
          size={17}
          tintColor={theme.primary}
        />
      ) : count !== null ? (
        <ThemedText type="small" themeColor="textSecondary">
          {count} {count === 1 ? 'clip' : 'clips'}
        </ThemedText>
      ) : null}
    </Pressable>
  );
}

function MetaRow({
  label,
  value,
  first,
}: {
  label: string;
  value: string;
  first?: boolean;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.metaRow,
        !first && styles.metaDivider,
        !first && { borderTopColor: theme.border },
      ]}>
      <ThemedText type="small" themeColor="textSecondary">
        {label}
      </ThemedText>
      <ThemedText type="smallBold" style={styles.metaValue}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, overflow: 'hidden' },
  safeArea: { flex: 1 },
  swipeArea: { flex: 1, overflow: 'hidden' },
  scroll: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  backButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -8,
  },
  detailTitle: { fontSize: 16, fontWeight: '800', flex: 1 },
  topBarRight: { flexDirection: 'row', gap: Spacing.three, alignItems: 'center' },
  content: { padding: Spacing.three, gap: Spacing.three },
  roomChrome: { paddingHorizontal: Spacing.three, gap: Spacing.two, paddingBottom: Spacing.one },
  segments: { flexDirection: 'row', gap: 5 },
  segment: { flex: 1, height: 3.5, borderRadius: 2 },
  segmentTrack: { height: 3.5, borderRadius: 2, overflow: 'hidden' },
  segmentFill: { height: '100%', borderRadius: 2 },
  roomChromeRow: { flexDirection: 'row', alignItems: 'center' },
  roomChromeSpacer: { flex: 1 },
  roomChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  roomChipText: { fontSize: 12, fontWeight: '800' },
  countdownPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  countdownText: { fontFamily: Fonts.mono, fontSize: 12.5, fontWeight: '700' },
  countdownPlaceholder: { width: 58, height: 27 },
  privateMedia: { height: 340, marginHorizontal: -18, borderRadius: 0 },
  heroCard: {
    borderWidth: 1,
    borderRadius: 18,
    padding: 18,
    gap: Spacing.two,
    overflow: 'hidden',
  },
  expandButton: {
    position: 'absolute',
    top: 10,
    right: 10,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(18, 33, 29, 0.66)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullImage: { width: '100%', height: 225, borderRadius: 12 },
  videoPlayer: { width: '100%', height: 225, borderRadius: 12, backgroundColor: '#000000' },
  fullViewBackdrop: { flex: 1, backgroundColor: '#000000' },
  fullSafeArea: { flex: 1 },
  fullTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  fullTitle: { fontSize: 16, fontWeight: '800', flex: 1, color: '#FFFFFF' },
  fullTopSpacer: { width: 32 },
  fullContent: { flex: 1, overflow: 'hidden' },
  fullTapArea: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  fullViewImage: { width: '100%', height: '100%' },
  fullVideo: { flex: 1, width: '100%', backgroundColor: '#000000' },
  fullSwatchView: { width: '86%', height: '62%', borderRadius: 18 },
  fullHex: { color: '#FFFFFF', marginTop: Spacing.three },
  fullTextContent: { padding: Spacing.four, flexGrow: 1, justifyContent: 'center' },
  fullText: { color: '#FFFFFF' },
  imagePlaceholder: {
    borderRadius: 12,
    padding: Spacing.four,
    alignItems: 'center',
  },
  fullSwatch: { width: '100%', height: 170, borderRadius: 12 },
  hexRow: { fontFamily: Fonts.mono, fontSize: 14.5 },
  linkTitle: { fontSize: 17, fontWeight: '800', lineHeight: 22 },
  linkDomain: { fontSize: 13, fontWeight: '700' },
  body: { ...TypeScale.bodyLarge },
  ocrCard: {
    borderWidth: 1,
    borderRadius: 18,
    padding: 18,
    gap: Spacing.two,
  },
  ocrLabel: { fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  ocrText: { fontFamily: Fonts.mono, fontSize: 12.5, lineHeight: 18 },
  metaCard: {
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 18,
    paddingVertical: 6,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.three,
    paddingVertical: 10,
  },
  metaDivider: { borderTopWidth: 1 },
  metaValue: { flex: 1, textAlign: 'right' },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.4)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.four,
    gap: Spacing.two,
  },
  grabBar: {
    width: 40,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: Spacing.one,
  },
  sheetTitle: { fontSize: 15.5, fontWeight: '800' },
  boardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingVertical: 11,
    paddingHorizontal: Spacing.two,
    borderRadius: 10,
  },
  boardRowLabel: { flex: 1, fontSize: 14.5, fontWeight: '700' },
  newBoardRow: { flexDirection: 'row', gap: Spacing.two, alignItems: 'center' },
  newBoardInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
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
  actions: {
    flexDirection: 'row',
    gap: Spacing.two,
    padding: Spacing.three,
    // Fixed height: stepping across kinds never moves the
    // filmstrip or bar vertically.
    height: 52 + Spacing.three * 2,
  },
  actionPlaceholder: { flex: 1, minHeight: 52 },
  actionButton: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 13,
    minHeight: 52,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  actionLabel: { fontSize: 11.5 },
  pressed: { opacity: 0.75 },
});
