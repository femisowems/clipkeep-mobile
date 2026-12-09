import { Image } from 'expo-image';
import { SymbolView } from 'expo-symbols';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Fonts, KindColors, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { localImageFile } from '@/lib/capture';
import { domainOf, isHexColor, relativeTime } from '@/lib/format';
import type { StoredClip } from '@/lib/types';

/**
 * One gallery tile (Design C): a white card with a kind row
 * (coloured dot + uppercase kind label, pin glyph when pinned,
 * ⋯ quick-actions button), the clip rendered by kind — text
 * preview, link title + domain, colour swatch + mono hex, image
 * with badges, file name — and a uniform "<time> · <source>"
 * footer with the board tag pill. Tapping opens the detail;
 * long-press or ⋯ opens the Clip actions sheet.
 */

export const KIND_LABELS: Record<StoredClip['kind'], string> = {
  text: 'Text',
  link: 'Link',
  image: 'Image',
  color: 'Colour',
  file: 'File',
};

// Presigned URLs live 15 minutes; cache per content hash with the
// fetch time and refetch when stale.
const urlCache = new Map<string, { url: string; fetchedAt: number }>();
const URL_TTL_MS = 10 * 60 * 1000;

function useImageUrl(clip: StoredClip, tokens: TokenProvider): string | null {
  const sha = clip.image?.sha256;
  const ext = clip.image ? imageExt(clip.image.file) : '';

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

function sourceLabel(clip: StoredClip): string {
  switch (clip.kind) {
    case 'link':
      return domainOf(clip.text ?? '');
    case 'image':
      return clip.sourceApp ?? 'Image';
    case 'file':
      return clip.file?.name ?? 'File';
    case 'color':
      return clip.sourceApp ?? 'Colour';
    default:
      return clip.sourceApp ?? 'Text';
  }
}

export function ClipTile({
  clip,
  tokens,
  onPress,
  onActions,
}: {
  clip: StoredClip;
  tokens: TokenProvider;
  onPress: (clip: StoredClip) => void;
  onActions: (clip: StoredClip) => void;
}) {
  const theme = useTheme();
  const imageUrl = useImageUrl(clip, tokens);
  const swatch =
    clip.kind === 'color' && clip.text && isHexColor(clip.text) ? clip.text.trim() : null;
  const when = relativeTime(clip.createdAt);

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
          <View style={styles.kindSpacer} />
          <Pressable onPress={() => onActions(clip)} hitSlop={6} style={styles.moreButton}>
            <SymbolView
              name={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
              size={17}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </View>

        {clip.kind === 'image' ? (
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
                <ThemedText style={[styles.imageBadgeText, { color: theme.onPrimary }]}>Contains text</ThemedText>
              </View>
            ) : null}
          </View>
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
          <ThemedText numberOfLines={4} style={styles.preview}>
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
      </ThemedView>
    </Pressable>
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
  previewBlock: { flex: 1, gap: 3 },
  linkTitle: { fontSize: 13.5, fontWeight: '700', lineHeight: 18 },
  linkDomain: { fontSize: 12, fontWeight: '700' },
  imageFrame: {
    height: 104,
    borderRadius: 10,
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
    backgroundColor: 'rgba(18, 33, 29, 0.72)',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  imageBadgeText: { fontSize: 10, fontWeight: '700' },
  swatch: { height: 62, borderRadius: 10 },
  hexText: { fontFamily: Fonts.mono, fontSize: 14.5 },
  footer: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  footerText: { ...TypeScale.tileFooter, flex: 1 },
  boardTag: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, maxWidth: 96 },
  boardTagText: { fontSize: 10, fontWeight: '700' },
});
