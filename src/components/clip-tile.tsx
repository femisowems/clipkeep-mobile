import { Image } from 'expo-image';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { localImageFile } from '@/lib/capture';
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
