import { Image, type ImageSource } from 'expo-image';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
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
  const [viewportWidth, setViewportWidth] = useState(0);
  // The id the strip last centred itself. Selection changes
  // that arrive from the strip (tap / scrub-settle) already
  // sit centred; only outside changes (detail swipe) need
  // the strip to follow.
  const centredIdRef = useRef<string | null>(null);
  const didInitialCentreRef = useRef(false);

  const currentIndex = clips.findIndex((clip) => clip.id === currentId);
  const accent = room === 'private' ? theme.vault : theme.primary;

  const centreIndex = useCallback(
    (index: number, animated: boolean) => {
      if (index < 0 || viewportWidth === 0) return;
      listRef.current?.scrollToOffset({
        offset: index * FILMSTRIP_STRIDE,
        animated,
      });
    },
    [viewportWidth],
  );

  // Follow outside selection changes (detail swipe, first
  // mount). Strip-originated changes set centredIdRef first,
  // so this stays out of their way.
  useEffect(() => {
    if (currentIndex < 0 || viewportWidth === 0) return;
    if (centredIdRef.current === currentId) return;
    centredIdRef.current = currentId;
    centreIndex(currentIndex, didInitialCentreRef.current);
    didInitialCentreRef.current = true;
  }, [currentId, currentIndex, viewportWidth, centreIndex]);

  const selectIndex = useCallback(
    (index: number) => {
      const clip = clips[index];
      if (!clip) return;
      onInteract?.();
      centredIdRef.current = clip.id;
      centreIndex(index, true);
      if (clip.id !== currentId) onSelect(clip);
    },
    [clips, currentId, onSelect, onInteract, centreIndex],
  );

  // Scrub-settle: when the strip comes to rest, the clip
  // nearest the centre becomes the selection. With the
  // centre padding below, offset / stride is that index.
  const settle = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const index = Math.round(event.nativeEvent.contentOffset.x / FILMSTRIP_STRIDE);
      const clamped = Math.max(0, Math.min(clips.length - 1, index));
      selectIndex(clamped);
    },
    [clips.length, selectIndex],
  );

  if (clips.length < 2 || currentIndex < 0) return null;

  const sidePadding = Math.max(0, (viewportWidth - FILMSTRIP_THUMB) / 2);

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
        keyExtractor={(clip) => clip.id}
        horizontal
        showsHorizontalScrollIndicator={false}
        onLayout={(event) => setViewportWidth(event.nativeEvent.layout.width)}
        getItemLayout={(_, index) => ({
          length: FILMSTRIP_STRIDE,
          offset: FILMSTRIP_STRIDE * index,
          index,
        })}
        initialNumToRender={14}
        maxToRenderPerBatch={14}
        windowSize={5}
        removeClippedSubviews
        decelerationRate="fast"
        snapToInterval={FILMSTRIP_STRIDE}
        snapToAlignment="start"
        onScrollBeginDrag={() => onInteract?.()}
        onScrollEndDrag={settle}
        onMomentumScrollEnd={settle}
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
  wrap: { paddingTop: 6, paddingBottom: 2, gap: 4 },
  counter: {
    fontFamily: Fonts.mono,
    fontSize: 11.5,
    textAlign: 'center',
  },
  thumb: {
    width: FILMSTRIP_THUMB,
    height: FILMSTRIP_THUMB,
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
