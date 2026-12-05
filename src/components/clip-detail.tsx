import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { Linking, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { formatBytes, isHexColor } from '@/lib/format';
import type { StoredClip } from '@/lib/types';

/**
 * The clip detail view (Design C): full content, the metadata that
 * matters, and Copy — getting a clip back onto this device's
 * clipboard is the point of the companion app. Editing, pinning and
 * board moves arrive with push sync (slice 3).
 */
export function ClipDetail({
  clip,
  tokens,
  onClose,
}: {
  clip: StoredClip | null;
  tokens: TokenProvider;
  onClose: () => void;
}) {
  const [fetched, setFetched] = useState<{ clipId: string; url: string } | null>(null);
  const [copiedClipId, setCopiedClipId] = useState<string | null>(null);

  const sha = clip?.image?.sha256;
  const ext = clip?.image ? imageExt(clip.image.file) : '';
  const clipId = clip?.id;

  useEffect(() => {
    if (!clipId || !sha) return;
    let cancelled = false;
    presignDownload(sha, ext, tokens)
      .then((res) => {
        if (!cancelled && res.exists && res.downloadUrl) {
          setFetched({ clipId, url: res.downloadUrl });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [clipId, sha, ext, tokens]);

  if (!clip) return null;

  const imageUrl = fetched?.clipId === clip.id ? fetched.url : null;
  const copied = copiedClipId === clip.id;

  const copyText =
    clip.kind === 'file' ? null : clip.kind === 'image' ? (clip.ocrText ?? null) : (clip.text ?? null);

  const copy = async () => {
    if (!copyText) return;
    await Clipboard.setStringAsync(copyText);
    setCopiedClipId(clip.id);
  };

  const swatch = clip.kind === 'color' && clip.text && isHexColor(clip.text) ? clip.text.trim() : null;

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <ThemedView style={styles.container}>
        <SafeAreaView style={styles.safeArea}>
          <View style={styles.topBar}>
            <ThemedText type="subtitle">Clip</ThemedText>
            <Pressable onPress={onClose} hitSlop={12}>
              <ThemedText type="linkPrimary">Done</ThemedText>
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.content}>
            {clip.kind === 'image' ? (
              imageUrl ? (
                <Image source={{ uri: imageUrl }} style={styles.fullImage} contentFit="contain" />
              ) : (
                <ThemedView type="backgroundElement" style={styles.imagePlaceholder}>
                  <ThemedText type="small" themeColor="textSecondary">
                    {clip.image?.width && clip.image?.height
                      ? `${clip.image.width} × ${clip.image.height} — image bytes not in the cloud`
                      : 'Image bytes not in the cloud'}
                  </ThemedText>
                </ThemedView>
              )
            ) : swatch ? (
              <View style={[styles.fullSwatch, { backgroundColor: swatch }]} />
            ) : null}

            {clip.kind === 'link' && clip.linkTitle ? (
              <ThemedText type="subtitle">{clip.linkTitle}</ThemedText>
            ) : null}

            {clip.kind !== 'image' && clip.text ? (
              <ThemedText selectable style={styles.body}>
                {clip.text}
              </ThemedText>
            ) : null}

            {clip.kind === 'image' && clip.ocrText ? (
              <>
                <ThemedText type="smallBold" themeColor="textSecondary">
                  TEXT IN IMAGE
                </ThemedText>
                <ThemedText selectable style={styles.body}>
                  {clip.ocrText}
                </ThemedText>
              </>
            ) : null}

            {clip.kind === 'file' && clip.file ? (
              <ThemedText style={styles.body}>
                {clip.file.name} · {formatBytes(clip.file.size)}
                {'\n'}
                <ThemedText type="small" themeColor="textSecondary">
                  Files sync as metadata only — the file itself stays on the device that copied it.
                </ThemedText>
              </ThemedText>
            ) : null}

            <View style={styles.meta}>
              <MetaRow label="Copied" value={new Date(clip.createdAt * 1000).toLocaleString()} />
              {clip.sourceApp ? <MetaRow label="From" value={clip.sourceApp} /> : null}
              {clip.board ? <MetaRow label="Board" value={clip.board} /> : null}
              {clip.pinned ? <MetaRow label="Pinned" value="Yes" /> : null}
            </View>
          </ScrollView>

          <View style={styles.actions}>
            {clip.kind === 'link' && clip.text ? (
              <Pressable
                onPress={() => Linking.openURL(clip.text!)}
                style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]}>
                <ThemedText type="smallBold">Open link</ThemedText>
              </Pressable>
            ) : null}
            {copyText ? (
              <Pressable
                onPress={copy}
                style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}>
                <ThemedText type="smallBold" style={styles.primaryButtonText}>
                  {copied ? 'Copied ✓' : 'Copy'}
                </ThemedText>
              </Pressable>
            ) : null}
          </View>
        </SafeAreaView>
      </ThemedView>
    </Modal>
  );
}

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.metaRow}>
      <ThemedText type="small" themeColor="textSecondary" style={styles.metaLabel}>
        {label}
      </ThemedText>
      <ThemedText type="small" style={styles.metaValue}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safeArea: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  content: { padding: Spacing.three, gap: Spacing.three },
  fullImage: { width: '100%', height: 320, borderRadius: 12 },
  imagePlaceholder: {
    borderRadius: 12,
    padding: Spacing.four,
    alignItems: 'center',
  },
  fullSwatch: { width: '100%', height: 160, borderRadius: 12 },
  body: { fontSize: 16, lineHeight: 23 },
  meta: { gap: Spacing.one, marginTop: Spacing.two },
  metaRow: { flexDirection: 'row', gap: Spacing.three },
  metaLabel: { width: 64 },
  metaValue: { flex: 1 },
  actions: {
    flexDirection: 'row',
    gap: Spacing.two,
    padding: Spacing.three,
  },
  primaryButton: {
    flex: 1,
    backgroundColor: BRAND_ACCENT,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
  },
  primaryButtonText: { color: '#FFFFFF' },
  secondaryButton: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#88888855',
  },
  pressed: { opacity: 0.75 },
});
