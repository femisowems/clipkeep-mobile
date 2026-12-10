import { Image, type ImageSource } from 'expo-image';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';

import { KIND_LABELS, useImageUrl } from '@/components/clip-tile';
import { ThemedText } from '@/components/themed-text';
import { Fonts, KindColors } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { TokenProvider } from '@/lib/api';
import type { ClipRoom } from '@/lib/db';
import { documentTypeLabel } from '@/lib/document';
import { domainOf, isHexColor } from '@/lib/format';
import { isVideoClip, type LocalClip, type VideoClip } from '@/lib/types';
import { cachedVideoPoster, requestVideoPoster } from '@/lib/video';

/**
 * The detail filmstrip (Variation D, Dec 10, 2026): one
 * 58pt thumbnail per clip in the scope the detail was opened
 * from — Gallery view / board / search / kind filter, or a
 * Protected room's run. Tap a thumbnail to jump straight to
 * that clip; scrub the strip and the clip nearest the centre
 * settles as the selection; swiping the detail steps the
 * selection and the strip follows, active thumbnail centred
 * with an accent ring. The list is virtualized with a fixed
 * item layout, so a 150-clip library scrubs smoothly.
 *
 * Room treatment: Private neighbours are blurred and dimmed
 * until they settle as the selection (a half-scrub never
 * exposes the next photo — play/duration chrome is hidden on
 * neighbours too); Sensitive thumbnails are masked outright —
 * a lock and dots, never secret content.
 */

export const FILMSTRIP_THUMB = 58;
const FILMSTRIP_GAP = 8;
export const FILMSTRIP_STRIDE = FILMSTRIP_THUMB + FILMSTRIP_GAP;

export function ClipFilmstrip({
  clips,
  currentId,
  tokens,
  room = null,
  onSelect,
  onInteract,
}: {
  clips: LocalClip[];
  currentId: string;
  tokens: TokenProvider;
  room?: ClipRoom | null;
  onSelect: (clip: LocalClip) => void;
  /** Any strip interaction — Protected rooms poke the vault's
   *  auto-lock idle timer with it. */
  onInteract?: () => void;
}) {
  const theme = useTheme();
  const listRef = useRef<FlatList<LocalClip>>(null);
  // The strip is full-bleed inside a full-screen detail, so
  // the window width is the right first-frame viewport: the
  // centre padding is correct on the very first render
  // instead of snapping in after onLayout (which shifted
  // every thumbnail and left the selection off-centre).
  // onLayout still refines it if the strip is ever inset.
  const windowWidth = useWindowDimensions().width;
  const [viewportWidth, setViewportWidth] = useState(windowWidth);
  // Selection changes that arrive from the strip itself
  // (tap / scrub-settle) are already being centred by the
  // strip; only outside changes (detail swipe, first mount)
  // need the follow effect below to centre them.
  const stripOriginatedIdRef = useRef<string | null>(null);
  const didInitialCentreRef = useRef(false);
  // Live scroll state, so settle/centre decisions are made
  // against where the strip actually is — never against a
  // stale render. draggingRef also stops the follow effect
  // fighting the user's finger mid-scrub.
  const offsetRef = useRef(0);
  const draggingRef = useRef(false);
  const momentumRef = useRef(false);

  const currentIndex = clips.findIndex((clip) => clip.id === currentId);
  const accent = room === 'private' ? theme.vault : theme.primary;
  const sidePadding = Math.max(0, (viewportWidth - FILMSTRIP_THUMB) / 2);

  // Frozen at mount: the offset that centres the clip the
  // detail opened on, so the first frame is already centred
  // (no scroll-in from clip 1). Later selection changes go
  // through centreIndex, never through this prop.
  const [initialOffset] = useState(() => Math.max(0, currentIndex) * FILMSTRIP_STRIDE);

  const centreIndex = useCallback(
    (index: number, animated: boolean) => {
      if (index < 0) return;
      const target = index * FILMSTRIP_STRIDE;
      // Already centred (within half a point): scrolling
      // again would restart an animation and can leave the
      // strip resting between thumbnails.
      if (Math.abs(offsetRef.current - target) < 0.5) return;
      offsetRef.current = target;
      listRef.current?.scrollToOffset({ offset: target, animated });
    },
    [],
  );

  // Follow outside selection changes (detail swipe, first
  // mount). Strip-originated changes mark themselves first,
  // so this stays out of their way; a finger on the strip
  // also wins — the settle handler resolves the selection
  // when the scrub comes to rest.
  useEffect(() => {
    if (currentIndex < 0) return;
    if (stripOriginatedIdRef.current === currentId) {
      stripOriginatedIdRef.current = null;
      return;
    }
    if (draggingRef.current || momentumRef.current) return;
    centreIndex(currentIndex, didInitialCentreRef.current);
    didInitialCentreRef.current = true;
  }, [currentId, currentIndex, viewportWidth, centreIndex]);

  const selectIndex = useCallback(
    (index: number, animatedCentre = true) => {
      const clip = clips[index];
      if (!clip) return;
      onInteract?.();
      // Only mark strip-originated when the selection will
      // actually change; a stale mark would swallow the
      // follow-centring of a later swipe back to this clip.
      if (clip.id !== currentId) stripOriginatedIdRef.current = clip.id;
      centreIndex(index, animatedCentre);
      if (clip.id !== currentId) onSelect(clip);
    },
    [clips, currentId, onSelect, onInteract, centreIndex],
  );

  // Scrub-settle: when the strip truly comes to rest, the
  // clip nearest the centre becomes the selection and the
  // strip centres it exactly, so counter, highlight,
  // centred thumbnail and displayed clip all agree. With
  // the centre padding below, offset / stride is that
  // index. This runs once per rest — onMomentumScrollEnd,
  // or onScrollEndDrag only when the finger lifts with no
  // momentum behind it. (Settling on every drag-end, as
  // before, fired a programmatic centre-scroll that fought
  // the native snap/momentum and left the strip resting
  // half a stride off with a stale highlight.)
  const settle = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.x;
      offsetRef.current = offset;
      const index = Math.round(offset / FILMSTRIP_STRIDE);
      const clamped = Math.max(0, Math.min(clips.length - 1, index));
      selectIndex(clamped);
    },
    [clips.length, selectIndex],
  );

  if (clips.length < 2 || currentIndex < 0) return null;

  return (
    <View style={styles.wrap}>
      <ThemedText
        style={[styles.counter, { color: theme.textSecondary }]}
        accessibilityLabel={`Clip ${currentIndex + 1} of ${clips.length}`}>
        Clip {currentIndex + 1} of {clips.length}
      </ThemedText>
      <FlatList
        ref={listRef}
        data={clips}
        // Without extraData the virtualized cells keep the
        // `active` value from when they first rendered, so
        // the ring stayed on the old thumbnail while the
        // counter moved on. currentId/room force cell
        // re-render on every selection change.
        extraData={`${currentId}:${room ?? ''}`}
        keyExtractor={(clip) => clip.id}
        horizontal
        showsHorizontalScrollIndicator={false}
        onLayout={(event) => {
          const width = event.nativeEvent.layout.width;
          if (width > 0 && Math.abs(width - viewportWidth) > 0.5) {
            setViewportWidth(width);
          }
        }}
        // The offset must include the centre padding: the
        // list uses it for windowing and its spacer views,
        // and omitting the padding misplaced cells by that
        // amount — thumbnails rendered squashed into slivers
        // at the window edge during a fast scrub.
        getItemLayout={(_, index) => ({
          length: FILMSTRIP_STRIDE,
          offset: sidePadding + FILMSTRIP_STRIDE * index,
          index,
        })}
        initialNumToRender={14}
        maxToRenderPerBatch={14}
        windowSize={7}
        // removeClippedSubviews stays OFF: on Android it
        // clips/squashes horizontal cells mid-scroll.
        decelerationRate="fast"
        // No snapToInterval: the native snap grid fought
        // the programmatic centring and parked the strip
        // between thumbnails. settle() centres exactly.
        contentOffset={{ x: initialOffset, y: 0 }}
        scrollEventThrottle={16}
        onScroll={(event) => {
          offsetRef.current = event.nativeEvent.contentOffset.x;
        }}
        onScrollBeginDrag={() => {
          draggingRef.current = true;
          onInteract?.();
        }}
        onScrollEndDrag={(event) => {
          draggingRef.current = false;
          const velocityX = event.nativeEvent.velocity?.x ?? 0;
          // Momentum will follow: let onMomentumScrollEnd
          // settle once, at rest.
          if (Math.abs(velocityX) > 0.05) return;
          settle(event);
        }}
        onMomentumScrollBegin={() => {
          momentumRef.current = true;
        }}
        onMomentumScrollEnd={(event) => {
          momentumRef.current = false;
          settle(event);
        }}
        contentContainerStyle={{ paddingHorizontal: sidePadding }}
        renderItem={({ item, index }) => (
          <FilmstripThumb
            clip={item}
            tokens={tokens}
            room={room}
            active={item.id === currentId}
            accent={accent}
            index={index}
            total={clips.length}
            onPress={() => selectIndex(index)}
          />
        )}
      />
    </View>
  );
}

function FilmstripThumb({
  clip,
  tokens,
  room,
  active,
  accent,
  index,
  total,
  onPress,
}: {
  clip: LocalClip;
  tokens: TokenProvider;
  room: ClipRoom | null;
  active: boolean;
  accent: string;
  index: number;
  total: number;
  onPress: () => void;
}) {
  const theme = useTheme();
  const masked = room === 'sensitive';
  // Private neighbours stay obscured until they settle as
  // the selection — artwork blurred and dimmed, and no
  // play/duration chrome leaking what they are.
  const obscured = room === 'private' && !active;
  const swatch =
    clip.kind === 'color' && clip.text && isHexColor(clip.text) ? clip.text.trim() : null;

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={
        masked
          ? `Clip ${index + 1} of ${total}, sensitive, masked`
          : `Clip ${index + 1} of ${total}, ${KIND_LABELS[clip.kind]}${room === 'private' ? ', private' : ''}`
      }
      style={[
        styles.thumb,
        {
          backgroundColor: theme.backgroundSelected,
          borderColor: active ? accent : 'transparent',
          opacity: active ? 1 : room === 'private' ? 0.75 : 0.65,
        },
      ]}>
      {masked ? (
        <View style={styles.thumbCentre}>
          <SymbolView
            name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            size={17}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={[styles.thumbLabel, { color: theme.textSecondary }]}>
            ••••
          </ThemedText>
        </View>
      ) : clip.kind === 'image' ? (
        <ImageThumb clip={clip} tokens={tokens} obscured={obscured} />
      ) : isVideoClip(clip) ? (
        <VideoThumb clip={clip} obscured={obscured} active={active} />
      ) : swatch ? (
        <View style={[styles.thumbFill, { backgroundColor: swatch }]} />
      ) : clip.kind === 'link' ? (
        <View style={[styles.thumbFill, styles.linkFill]}>
          <ThemedText numberOfLines={2} style={styles.linkDomain}>
            {domainOf(clip.text ?? '')}
          </ThemedText>
        </View>
      ) : (
        <View style={styles.thumbCentre}>
          <SymbolView
            name={
              clip.kind === 'document' || clip.kind === 'file'
                ? { ios: 'doc', android: 'description', web: 'description' }
                : { ios: 'text.alignleft', android: 'notes', web: 'notes' }
            }
            size={17}
            tintColor={active ? accent : theme.textSecondary}
          />
          <ThemedText
            numberOfLines={1}
            style={[styles.thumbLabel, { color: active ? accent : theme.textSecondary }]}>
            {clip.kind === 'document'
              ? documentTypeLabel(clip)
              : KIND_LABELS[clip.kind].toUpperCase()}
          </ThemedText>
        </View>
      )}
      {obscured ? <View pointerEvents="none" style={styles.obscureVeil} /> : null}
      <View
        pointerEvents="none"
        style={[styles.kindDot, { backgroundColor: KindColors[clip.kind] }]}
      />
    </Pressable>
  );
}

function ImageThumb({
  clip,
  tokens,
  obscured,
}: {
  clip: LocalClip;
  tokens: TokenProvider;
  obscured: boolean;
}) {
  const theme = useTheme();
  const imageUrl = useImageUrl(clip, tokens);
  if (!imageUrl) {
    return (
      <View style={styles.thumbCentre}>
        <SymbolView
          name={{ ios: 'photo', android: 'image', web: 'image' }}
          size={17}
          tintColor={theme.textSecondary}
        />
        <ThemedText style={[styles.thumbLabel, { color: theme.textSecondary }]}>IMAGE</ThemedText>
      </View>
    );
  }
  return (
    <Image
      source={{ uri: imageUrl }}
      style={styles.thumbFill}
      contentFit="cover"
      blurRadius={obscured ? 14 : 0}
      transition={0}
      recyclingKey={clip.id}
    />
  );
}

function VideoThumb({
  clip,
  obscured,
  active,
}: {
  clip: VideoClip;
  obscured: boolean;
  active: boolean;
}) {
  const [posterResult, setPosterResult] = useState(() => cachedVideoPoster(clip.video.file));
  useEffect(() => {
    if (posterResult?.poster) return;
    let cancelled = false;
    requestVideoPoster(clip).then((result) => {
      if (!cancelled && result.poster) setPosterResult(result);
    });
    return () => {
      cancelled = true;
    };
  }, [clip, posterResult?.poster]);
  const poster = posterResult?.poster ?? null;
  return (
    <View style={styles.thumbFill}>
      {poster ? (
        <Image
          source={poster as ImageSource}
          style={styles.thumbFill}
          contentFit="cover"
          blurRadius={obscured ? 14 : 0}
          transition={0}
          recyclingKey={clip.id}
        />
      ) : (
        <View style={[styles.thumbFill, { backgroundColor: KindColors.video }]} />
      )}
      {active ? (
        <View style={styles.playBadge}>
          <SymbolView
            name={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
            size={11}
            tintColor="#FFFFFF"
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingTop: 6, paddingBottom: 2, gap: 4, height: 6 + 16 + 4 + FILMSTRIP_THUMB + 2 },
  counter: {
    fontFamily: Fonts.mono,
    fontSize: 11.5,
    textAlign: 'center',
  },
  thumb: {
    // Fixed 58pt at all times — never shrink or grow with
    // the row, mid-scroll or on selection change.
    width: FILMSTRIP_THUMB,
    height: FILMSTRIP_THUMB,
    flexShrink: 0,
    flexGrow: 0,
    borderRadius: 14,
    borderWidth: 2,
    marginRight: FILMSTRIP_GAP,
    overflow: 'hidden',
  },
  thumbFill: { width: '100%', height: '100%' },
  thumbCentre: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingHorizontal: 4,
  },
  thumbLabel: {
    fontFamily: Fonts.mono,
    fontSize: 8.5,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  linkFill: {
    backgroundColor: KindColors.link,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 5,
  },
  linkDomain: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '800',
    textAlign: 'center',
  },
  obscureVeil: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(13, 10, 6, 0.35)',
  },
  kindDot: {
    position: 'absolute',
    left: 5,
    bottom: 5,
    width: 7,
    height: 7,
    borderRadius: 3.5,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.85)',
  },
  playBadge: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    marginLeft: -11,
    marginTop: -11,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: 'rgba(18, 33, 29, 0.66)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
