import { Image, type ImageSource } from 'expo-image';
import { SymbolView } from 'expo-symbols';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Fonts, KindColors, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { localImageFile } from '@/lib/capture';
import { documentTypeLabel } from '@/lib/document';
import { domainOf, formatBytes, formatDuration, isCodeLikeText, isHexColor, relativeTime } from '@/lib/format';
import { type DocumentClip, type LocalClip, type VideoClip } from '@/lib/types';
import { cachedVideoPoster, requestVideoPoster } from '@/lib/video';

/**
 * One gallery tile (Design C): a white card with a kind row
 * (coloured dot + uppercase kind label, pin glyph when pinned,
 * ⋯ quick-actions button), the clip rendered by kind — text
 * preview, link title + domain, colour swatch + mono hex, image
 * with badges, file name, video poster with play + duration
 * badges — and a uniform "<time> · <source>"
 * footer with the board tag pill. Tapping opens the detail;
 * long-press or ⋯ opens the Clip actions sheet.
 */

export const KIND_LABELS: Record<LocalClip['kind'], string> = {
  text: 'Text',
  link: 'Link',
  image: 'Image',
  color: 'Colour',
  file: 'File',
  video: 'Video',
  document: 'Document',
};

// Presigned URLs live 15 minutes; cache per content hash with the
// fetch time and refetch when stale.
const urlCache = new Map<string, { url: string; fetchedAt: number }>();
const URL_TTL_MS = 10 * 60 * 1000;

export function useImageUrl(clip: LocalClip, tokens: TokenProvider): string | null {
  const image = clip.kind === 'image' ? clip.image : undefined;
  const sha = image?.sha256;
  const ext = image ? imageExt(image.file) : '';

  // Bytes on this device win: instant, and available before
  // the cloud copy lands (a phone capture used to sit behind
  // the cloud check and showed a placeholder until relaunch).
  // Recomputed when the content address changes — the digest
  // migration rewrites it in place.
  const localUri = useMemo(() => {
    if (!sha || clip.kind !== 'image') return null;
    try {
      const file = localImageFile(sha, ext);
      return file.exists ? file.uri : null;
    } catch {
      return null;
    }
  }, [sha, ext, clip.kind]);

  const [entry, setEntry] = useState<{ sha: string; url: string } | null>(() => {
    if (!sha) return null;
    const hit = urlCache.get(sha);
    return hit && Date.now() - hit.fetchedAt < URL_TTL_MS ? { sha, url: hit.url } : null;
  });

  useEffect(() => {
    if (!sha || clip.kind !== 'image' || localUri) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hit = urlCache.get(sha);
    if (hit && Date.now() - hit.fetchedAt < URL_TTL_MS) {
      // Adopt the cached URL asynchronously, the same shape
      // as a fetch resolving — covers the content address
      // changing to one whose URL is already cached.
      Promise.resolve().then(() => {
        if (!cancelled) setEntry({ sha, url: hit.url });
      });
      return () => {
        cancelled = true;
      };
    }
    // The bytes may still be uploading from another device
    // when the tile first checks — re-check a few times
    // instead of leaving the placeholder up until relaunch.
    const retryDelaysMs = [4_000, 12_000, 30_000];
    const attempt = (retry: number) => {
      presignDownload(sha, ext, tokens)
        .then((res) => {
          if (cancelled) return;
          if (res.exists && res.downloadUrl) {
            urlCache.set(sha, { url: res.downloadUrl, fetchedAt: Date.now() });
            setEntry({ sha, url: res.downloadUrl });
            return;
          }
          if (retry < retryDelaysMs.length) {
            timer = setTimeout(() => attempt(retry + 1), retryDelaysMs[retry]);
          }
        })
        .catch(() => {
          // Offline or a transient failure: same bounded
          // re-check; the tile renders from metadata meanwhile.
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
  }, [sha, ext, clip.kind, tokens, localUri]);

  if (localUri) return localUri;
  return sha && entry?.sha === sha ? entry.url : null;
}

function sourceLabel(clip: LocalClip): string {
  switch (clip.kind) {
    case 'link':
      return domainOf(clip.text ?? '');
    case 'image':
      return clip.sourceApp ?? 'Image';
    case 'file':
      return clip.file?.name ?? 'File';
    case 'color':
      return clip.sourceApp ?? 'Colour';
    case 'video':
      return clip.sourceApp ?? 'Video';
    case 'document':
      return clip.sourceApp ?? documentTypeLabel(clip);
    default:
      return clip.sourceApp ?? 'Text';
  }
}

export function ClipTile({
  clip,
  tokens,
  onPress,
  onActions,
  fresh = false,
  onFlashDone,
  secret = false,
}: {
  clip: LocalClip;
  tokens: TokenProvider;
  onPress: (clip: LocalClip) => void;
  onActions: (clip: LocalClip) => void;
  /** True for the clip that just landed via capture/share — it
   *  plays the Design C flash (teal ring + tint fade) once. */
  fresh?: boolean;
  onFlashDone?: (id: string) => void;
  /** True when capture-time detection marked this clip
   *  sensitive: it lives in the Sensitive room and syncs
   *  only encrypted. The flag is a store column, not a
   *  record field, so the Gallery passes it in from the
   *  secret id set. */
  secret?: boolean;
}) {
  const theme = useTheme();
  const imageUrl = useImageUrl(clip, tokens);
  const swatch =
    clip.kind === 'color' && clip.text && isHexColor(clip.text) ? clip.text.trim() : null;
  const when = relativeTime(clip.createdAt);
  const monoPreview =
    clip.kind === 'text' && clip.text ? isCodeLikeText(clip.text) : false;

  // The fresh-clip flash: a teal ring plus a tint that starts
  // solid and fades to the surface colour over ~1.6s, matching
  // the mockup's flashbg timing. Plays once per clip id.
  const [flash] = useState(() => new Animated.Value(0));
  const flashedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!fresh || flashedFor.current === clip.id) return;
    flashedFor.current = clip.id;
    flash.setValue(1);
    const anim = Animated.timing(flash, {
      toValue: 0,
      duration: 1600,
      easing: Easing.out(Easing.quad),
      useNativeDriver: true,
    });
    anim.start(() => onFlashDone?.(clip.id));
    return () => anim.stop();
  }, [fresh, clip.id, flash, onFlashDone]);

  return (
    <Pressable
      onPress={() => onPress(clip)}
      onLongPress={() => onActions(clip)}
      style={styles.pressable}>
      <ThemedView type="surface" style={[styles.tile, { borderColor: theme.border }]}>
        <View style={styles.kindRow}>
          <View style={[styles.kindDot, { backgroundColor: KindColors[clip.kind] }]} />
          <ThemedText
            style={[styles.kindLabel, { color: theme.textSecondary }]}
            numberOfLines={1}>
            {KIND_LABELS[clip.kind]}
          </ThemedText>
          {clip.pinned ? (
            <SymbolView
              name={{ ios: 'pin.fill', android: 'push_pin', web: 'push_pin' }}
              size={11}
              tintColor={theme.primary}
            />
          ) : null}
          {secret ? (
            <SymbolView
              name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
              size={11}
              tintColor={theme.textSecondary}
            />
          ) : null}
          <View style={styles.kindSpacer} />
          <Pressable onPress={() => onActions(clip)} hitSlop={6} style={styles.moreButton}>
            <SymbolView
              name={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
              size={17}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </View>

        {'protected' in clip && clip.protected ? (
          // A sealed Protected row (pulled, not yet
          // materialized — or its bytes are still arriving):
          // masked placeholder, never content. Its wire kind
          // may be 'file' for a Private video/document, so
          // the label stays generic until the vault opens it.
          <View style={styles.imageFrame}>
            <View style={[styles.videoFallback, { backgroundColor: theme.border }]}>
              <SymbolView
                name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                size={22}
                tintColor={theme.textSecondary}
              />
              <ThemedText numberOfLines={1} style={[styles.videoName, { color: theme.textSecondary }]}>
                Sealed clip
              </ThemedText>
            </View>
          </View>
        ) : clip.kind === 'image' ? (
          <View style={styles.imageFrame}>
            {imageUrl ? (
              <Image source={{ uri: imageUrl }} style={styles.image} contentFit="cover" />
            ) : (
              <ThemedText type="small" themeColor="textSecondary">
                {clip.image?.width && clip.image?.height
                  ? `${clip.image.width} × ${clip.image.height}`
                  : 'Image'}
              </ThemedText>
            )}
            <View style={styles.imageBadgeLeft}>
              <ThemedText style={[styles.imageBadgeText, { color: theme.onPrimary }]}>Image · {when}</ThemedText>
            </View>
            {clip.ocrText ? (
              <View style={styles.imageBadgeRight}>
                <ThemedText style={[styles.imageBadgeText, styles.ocrFlagText]}>Contains text</ThemedText>
              </View>
            ) : null}
          </View>
        ) : clip.kind === 'video' ? (
          <VideoTileBody clip={clip} when={when} />
        ) : clip.kind === 'document' ? (
          <DocumentTileBody clip={clip} />
        ) : swatch ? (
          <>
            <View style={[styles.swatch, { backgroundColor: swatch }]} />
            <ThemedText style={styles.hexText}>{swatch.toUpperCase()}</ThemedText>
          </>
        ) : clip.kind === 'link' ? (
          <View style={styles.previewBlock}>
            <ThemedText numberOfLines={3} style={styles.linkTitle}>
              {clip.linkTitle ?? clip.text ?? ''}
            </ThemedText>
            <ThemedText
              numberOfLines={1}
              style={[styles.linkDomain, { color: KindColors.link }]}>
              {domainOf(clip.text ?? '')}
            </ThemedText>
          </View>
        ) : (
          <ThemedText
            numberOfLines={4}
            style={monoPreview ? styles.monoPreview : styles.preview}>
            {clip.kind === 'file' ? (clip.file?.name ?? '') : (clip.text ?? '')}
          </ThemedText>
        )}

        <View style={styles.footer}>
          <ThemedText
            themeColor="textSecondary"
            numberOfLines={1}
            style={styles.footerText}>
            {when} · {sourceLabel(clip)}
          </ThemedText>
          {clip.board ? (
            <ThemedView type="backgroundSelected" style={styles.boardTag}>
              <ThemedText
                numberOfLines={1}
                style={[styles.boardTagText, { color: theme.boardTagText }]}>
                {clip.board}
              </ThemedText>
            </ThemedView>
          ) : null}
        </View>
        {fresh ? (
          <>
            <Animated.View
              pointerEvents="none"
              style={[
                styles.flashTint,
                { backgroundColor: theme.flashTint, opacity: flash },
              ]}
            />
            <Animated.View
              pointerEvents="none"
              style={[
                styles.flashRing,
                { borderColor: theme.primary, opacity: flash },
              ]}
            />
          </>
        ) : null}
      </ThemedView>
    </Pressable>
  );
}

/** A video tile's body: the generated poster frame when the
 *  video module can produce one, over the same full-bleed
 *  frame the image tile uses — a centred play badge, the
 *  "Video · <time>" badge, and the duration badge once the
 *  duration is known (stored at intake, or learned by the
 *  poster pass). Without a poster — older binary, or a file
 *  that won't load — the fallback is a kind-coloured frame
 *  with the video's name, never a blank tile. */
function VideoTileBody({ clip, when }: { clip: VideoClip; when: string }) {
  const theme = useTheme();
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
  const durationMs = clip.video.durationMs ?? posterResult?.durationMs;
  return (
    <View style={styles.imageFrame}>
      {poster ? (
        // The poster is expo-video's native image reference —
        // expo-image accepts it as a source directly.
        <Image source={poster as ImageSource} style={styles.image} contentFit="cover" />
      ) : (
        <View style={[styles.videoFallback, { backgroundColor: KindColors.video }]}>
          <SymbolView
            name={{ ios: 'play.rectangle.fill', android: 'smart_display', web: 'smart_display' }}
            size={24}
            tintColor="#FFFFFF"
          />
          <ThemedText numberOfLines={1} style={styles.videoName}>
            {clip.video.name}
          </ThemedText>
        </View>
      )}
      <View style={styles.videoPlayBadge}>
        <SymbolView
          name={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
          size={13}
          tintColor="#FFFFFF"
        />
      </View>
      <View style={styles.imageBadgeLeft}>
        <ThemedText style={[styles.imageBadgeText, { color: theme.onPrimary }]}>
          Video · {when}
        </ThemedText>
      </View>
      {durationMs ? (
        <View style={styles.videoDurationBadge}>
          <ThemedText style={[styles.imageBadgeText, { color: theme.onPrimary }]}>
            {formatDuration(durationMs)}
          </ThemedText>
        </View>
      ) : null}
    </View>
  );
}

/** A document tile's body: a kind-coloured frame with the
 *  document glyph, its shared name, and a type · size line
 *  (PDF · 1.2 MB) — documents have no poster to generate,
 *  so the frame carries identity, like the video fallback. */
function DocumentTileBody({ clip }: { clip: DocumentClip }) {
  return (
    <View style={styles.imageFrame}>
      <View style={[styles.videoFallback, { backgroundColor: KindColors.document }]}>
        <SymbolView
          name={{ ios: 'doc.fill', android: 'description', web: 'description' }}
          size={24}
          tintColor="#FFFFFF"
        />
        <ThemedText numberOfLines={1} style={styles.videoName}>
          {clip.document.name}
        </ThemedText>
        <ThemedText numberOfLines={1} style={styles.documentMeta}>
          {documentTypeLabel(clip)} · {formatBytes(clip.document.size)}
        </ThemedText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pressable: { flex: 1 },
  tile: {
    flex: 1,
    borderRadius: 16,
    borderWidth: 1,
    padding: 12,
    gap: Spacing.two,
    minHeight: 118,
  },
  kindRow: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 22 },
  kindDot: { width: 8, height: 8, borderRadius: 4 },
  kindLabel: {
    ...TypeScale.tileKind,
    textTransform: 'uppercase',
  },
  kindSpacer: { flex: 1 },
  moreButton: {
    width: 30,
    height: 30,
    marginTop: -6,
    marginRight: -6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  preview: { ...TypeScale.tilePreview, flex: 1 },
  monoPreview: { fontFamily: Fonts.mono, fontSize: 15, lineHeight: 21, flex: 1 },
  previewBlock: { flex: 1, gap: 3 },
  linkTitle: { fontSize: 13.5, fontWeight: '700', lineHeight: 18 },
  linkDomain: { fontSize: 12, fontWeight: '700' },
  imageFrame: {
    height: 104,
    // Full-bleed: the mockup's image tile runs the photo to the
    // card's edges, so the frame cancels the tile's padding.
    marginHorizontal: -12,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: { width: '100%', height: '100%', position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  imageBadgeLeft: {
    position: 'absolute',
    left: 6,
    bottom: 6,
    backgroundColor: 'rgba(18, 33, 29, 0.72)',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  imageBadgeRight: {
    position: 'absolute',
    right: 6,
    bottom: 6,
    // The mockup's OCR flag is a near-white pill with deep
    // purple text (the left "Image · time" badge stays dark).
    backgroundColor: 'rgba(255, 255, 255, 0.92)',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  imageBadgeText: { fontSize: 10, fontWeight: '700' },
  ocrFlagText: { color: '#4C1D95', fontSize: 9.5, fontWeight: '800' },
  videoFallback: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 12,
  },
  videoName: { color: '#FFFFFF', fontSize: 11, fontWeight: '700' },
  documentMeta: { color: 'rgba(255, 255, 255, 0.85)', fontSize: 10, fontWeight: '700' },
  videoPlayBadge: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    marginLeft: -17,
    marginTop: -17,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(18, 33, 29, 0.66)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoDurationBadge: {
    position: 'absolute',
    right: 6,
    bottom: 6,
    backgroundColor: 'rgba(18, 33, 29, 0.72)',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  flashTint: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 16,
  },
  flashRing: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 16,
    borderWidth: 3,
  },
  swatch: { height: 62, borderRadius: 10 },
  hexText: { fontFamily: Fonts.mono, fontSize: 14.5 },
  footer: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  footerText: { ...TypeScale.tileFooter, flex: 1 },
  boardTag: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, maxWidth: 96 },
  boardTagText: { fontSize: 10, fontWeight: '700' },
});
