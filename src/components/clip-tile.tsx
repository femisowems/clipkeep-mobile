import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { domainOf, formatBytes, isHexColor, relativeTime } from '@/lib/format';
import type { StoredClip } from '@/lib/types';

/**
 * One gallery tile (Design C): the clip rendered by kind — text
 * preview, link with its domain, colour as a swatch, image as a
 * thumbnail, file as name + size. Pinned clips carry a PINNED chip.
 */

// Presigned URLs live 15 minutes; cache per content hash with the
// fetch time and refetch when stale.
const urlCache = new Map<string, { url: string; fetchedAt: number }>();
const URL_TTL_MS = 10 * 60 * 1000;

function useImageUrl(clip: StoredClip, tokens: TokenProvider): string | null {
  const sha = clip.image?.sha256;
  const ext = clip.image ? imageExt(clip.image.file) : '';
  const [entry, setEntry] = useState<{ sha: string; url: string } | null>(() => {
    if (!sha) return null;
    const hit = urlCache.get(sha);
    return hit && Date.now() - hit.fetchedAt < URL_TTL_MS ? { sha, url: hit.url } : null;
  });

  useEffect(() => {
    if (!sha || clip.kind !== 'image') return;
    const hit = urlCache.get(sha);
    if (hit && Date.now() - hit.fetchedAt < URL_TTL_MS) return;
    let cancelled = false;
    presignDownload(sha, ext, tokens)
      .then((res) => {
        if (cancelled || !res.exists || !res.downloadUrl) return;
        urlCache.set(sha, { url: res.downloadUrl, fetchedAt: Date.now() });
        setEntry({ sha, url: res.downloadUrl });
      })
      .catch(() => {
        // Bytes not in the cloud (or offline): the tile renders
        // from metadata instead.
      });
    return () => {
      cancelled = true;
    };
  }, [sha, ext, clip.kind, tokens]);

  return sha && entry?.sha === sha ? entry.url : null;
}

function footerText(clip: StoredClip): string {
  const when = relativeTime(clip.createdAt);
  switch (clip.kind) {
    case 'link':
      return `${domainOf(clip.text ?? '')} · ${when}`;
    case 'image': {
      const ext = clip.image ? imageExt(clip.image.file).toUpperCase() : 'IMG';
      const dims =
        clip.image?.width && clip.image?.height
          ? ` · ${clip.image.width} × ${clip.image.height}`
          : '';
      return `${ext}${dims} · ${when}`;
    }
    case 'file':
      return `${clip.file ? formatBytes(clip.file.size) : ''} · ${when}`;
    case 'color':
      return `${clip.text ?? ''} · ${when}`;
    default:
      return `${clip.sourceApp ?? 'Text'} · ${when}`;
  }
}

export function ClipTile({
  clip,
  tokens,
  onPress,
}: {
  clip: StoredClip;
  tokens: TokenProvider;
  onPress: (clip: StoredClip) => void;
}) {
  const imageUrl = useImageUrl(clip, tokens);
  const swatch =
    clip.kind === 'color' && clip.text && isHexColor(clip.text) ? clip.text.trim() : null;

  return (
    <Pressable onPress={() => onPress(clip)} style={styles.pressable}>
      <ThemedView type="backgroundElement" style={styles.tile}>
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
          </View>
        ) : swatch ? (
          <View style={[styles.swatch, { backgroundColor: swatch }]} />
        ) : (
          <ThemedText type="small" numberOfLines={5} style={styles.preview}>
            {clip.kind === 'link'
              ? (clip.linkTitle ?? clip.text ?? '')
              : clip.kind === 'file'
                ? (clip.file?.name ?? '')
                : (clip.text ?? '')}
          </ThemedText>
        )}

        <View style={styles.footer}>
          <ThemedText type="small" themeColor="textSecondary" numberOfLines={1} style={styles.footerText}>
            {footerText(clip)}
          </ThemedText>
          {clip.board ? (
            <ThemedView type="backgroundSelected" style={styles.boardTag}>
              <ThemedText type="small" numberOfLines={1} style={styles.boardTagText}>
                {clip.board}
              </ThemedText>
            </ThemedView>
          ) : null}
          {clip.pinned ? (
            <ThemedText type="small" style={styles.pinned}>
              PINNED
            </ThemedText>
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
    borderRadius: 14,
    padding: Spacing.two,
    gap: Spacing.two,
    minHeight: 132,
  },
  preview: { flex: 1, lineHeight: 19 },
  imageFrame: {
    flex: 1,
    borderRadius: 8,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 84,
  },
  image: { width: '100%', height: '100%', position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  swatch: { flex: 1, borderRadius: 8, minHeight: 84 },
  footer: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  footerText: { flex: 1, fontSize: 11 },
  boardTag: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, maxWidth: 96 },
  boardTagText: { fontSize: 10, fontWeight: '700' },
  pinned: { fontSize: 10, fontWeight: '700', letterSpacing: 0.5 },
});
