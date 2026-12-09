import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { useEffect, useMemo, useState } from 'react';
import {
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
import { SnippetFill } from '@/components/snippet-fill';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { imageExt, presignDownload, type TokenProvider } from '@/lib/api';
import { localImageFile } from '@/lib/capture';
import { getSnippetName, type BoardCount } from '@/lib/db';
import { formatBytes, isHexColor } from '@/lib/format';
import { askedPlaceholders, autoValues, resolveSnippet } from '@/lib/snippets';
import type { StoredClip } from '@/lib/types';

export interface ClipPatch {
  pinned?: boolean;
  board?: string | null;
  deleted?: boolean;
  isSnippet?: boolean;
  text?: string;
}

/**
 * The clip detail view (Design C): full content, the metadata that
 * matters, and the action bar — Copy / Pin / Board / Delete. An
 * Edit button in the top bar (beside Done) opens a text editor for
 * text/link clips. Slice 3
 * wired the actions to the store: every change is a local mutation
 * that the next push carries to the other devices. Delete confirms
 * inline (first tap arms it, second tap deletes). Text and link
 * clips can also be marked as snippets (roadmap #8): a snippet's
 * primary action fills its {placeholders} in — via the fill-in
 * sheet when it asks questions, instantly when it doesn't.
 */
export function ClipDetail({
  clip,
  tokens,
  boards,
  onMutate,
  onClose,
}: {
  clip: StoredClip | null;
  tokens: TokenProvider;
  boards: BoardCount[];
  onMutate: (patch: ClipPatch) => Promise<StoredClip | null>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [fetched, setFetched] = useState<{ clipId: string; url: string } | null>(null);
  const [copiedClipId, setCopiedClipId] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fillOpen, setFillOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [snippetName, setSnippetName] = useState('');

  const sha = clip?.image?.sha256;
  const ext = clip?.image ? imageExt(clip.image.file) : '';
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
  if (clipId !== armClipId) {
    setArmClipId(clipId);
    setConfirmingDelete(false);
    setPickerOpen(false);
    setFillOpen(false);
    setEditOpen(false);
    setNewBoardName('');
  }

  if (!clip) return null;

  const imageUrl = localUri ?? (fetched?.clipId === clip.id ? fetched.url : null);
  const copied = copiedClipId === clip.id;

  const copyText =
    clip.kind === 'file' ? null : clip.kind === 'image' ? (clip.ocrText ?? null) : (clip.text ?? null);

  const copy = async () => {
    if (!copyText) return;
    await Clipboard.setStringAsync(copyText);
    setCopiedClipId(clip.id);
  };

  // Snippets (text/link clips only): the primary action fills
  // the template in instead of copying it raw.
  const isSnippetClip =
    clip.isSnippet === true && (clip.kind === 'text' || clip.kind === 'link') && !!clip.text;
  const snippetAsked = isSnippetClip ? askedPlaceholders(clip.text!, snippetName || undefined) : [];

  const useSnippet = async () => {
    if (!clip.text) return;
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
      <Modal visible animationType="slide" onRequestClose={onClose}>
      <ThemedView style={styles.container}>
        <SafeAreaView style={styles.safeArea}>
          <View style={styles.topBar}>
            <ThemedText type="subtitle">Clip</ThemedText>
            <View style={styles.topBarActions}>
              {(clip.kind === 'text' || clip.kind === 'link') && clip.text ? (
                <Pressable onPress={() => setEditOpen(true)} hitSlop={12}>
                  <ThemedText type="linkPrimary">Edit</ThemedText>
                </Pressable>
              ) : null}
              <Pressable onPress={onClose} hitSlop={12}>
                <ThemedText type="linkPrimary">Done</ThemedText>
              </Pressable>
            </View>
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
              {clip.isSnippet ? <MetaRow label="Snippet" value="Yes" /> : null}
              {clip.kind === 'link' && clip.text ? (
                <Pressable onPress={() => Linking.openURL(clip.text!)} hitSlop={8}>
                  <ThemedText type="linkPrimary">Open link</ThemedText>
                </Pressable>
              ) : null}
            </View>
          </ScrollView>

          {pickerOpen ? (
            <View style={styles.picker}>
              <ThemedText type="smallBold" themeColor="textSecondary">
                MOVE TO BOARD
              </ThemedText>
              <BoardRow
                label="No board"
                selected={clip.board === null}
                onPress={() => chooseBoard(null)}
              />
              {boards.map((b) => (
                <BoardRow
                  key={b.name}
                  label={b.name}
                  selected={clip.board === b.name}
                  onPress={() => chooseBoard(b.name)}
                />
              ))}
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
            </View>
          ) : null}

          <View style={styles.actions}>
            {isSnippetClip ? (
              <Pressable
                onPress={useSnippet}
                style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}>
                <ThemedText type="smallBold" style={{ color: theme.onPrimary }} numberOfLines={1} adjustsFontSizeToFit>
                  {copied ? 'Copied ✓' : snippetAsked.length > 0 ? 'Fill in' : 'Copy'}
                </ThemedText>
              </Pressable>
            ) : copyText ? (
              <Pressable
                onPress={copy}
                style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}>
                <ThemedText type="smallBold" style={{ color: theme.onPrimary }} numberOfLines={1} adjustsFontSizeToFit>
                  {copied ? 'Copied ✓' : 'Copy'}
                </ThemedText>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => onMutate({ pinned: !clip.pinned })}
              style={({ pressed }) => [
                styles.secondaryButton,
                { borderColor: theme.border },
                pressed && styles.pressed,
              ]}>
              <ThemedText type="smallBold" numberOfLines={1}>{clip.pinned ? 'Unpin' : 'Pin'}</ThemedText>
            </Pressable>
            {(clip.kind === 'text' || clip.kind === 'link') && clip.text ? (
              <Pressable
                onPress={() => onMutate({ isSnippet: !clip.isSnippet })}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  { borderColor: theme.border },
                  clip.isSnippet && { borderColor: theme.snippet },
                  pressed && styles.pressed,
                ]}>
                <ThemedText
                  type="smallBold"
                  numberOfLines={1}
                  style={clip.isSnippet ? { color: theme.snippet } : undefined}>
                  Snippet
                </ThemedText>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => setPickerOpen((open) => !open)}
              style={({ pressed }) => [
                styles.secondaryButton,
                { borderColor: theme.border },
                pressed && styles.pressed,
              ]}>
              <ThemedText type="smallBold" numberOfLines={1}>Board</ThemedText>
            </Pressable>
            <Pressable
              onPress={() => {
                if (confirmingDelete) {
                  void onMutate({ deleted: true });
                } else {
                  setConfirmingDelete(true);
                }
              }}
              style={({ pressed }) => [
                confirmingDelete ? styles.deleteArmedButton : styles.secondaryButton,
                { borderColor: theme.border, backgroundColor: confirmingDelete ? theme.danger : undefined },
                pressed && styles.pressed,
              ]}>
              <ThemedText
                type="smallBold"
                style={{ color: confirmingDelete ? theme.onPrimary : theme.danger }}>
                {confirmingDelete ? 'Confirm delete' : 'Delete'}
              </ThemedText>
            </Pressable>
          </View>
        </SafeAreaView>
      </ThemedView>
      </Modal>
      <SnippetFill clip={fillOpen ? clip : null} onClose={() => setFillOpen(false)} />
      <ClipEdit
        clip={editOpen ? clip : null}
        onSave={async (text) => {
          await onMutate({ text });
        }}
        onClose={() => setEditOpen(false)}
      />
    </>
  );
}

function BoardRow({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable onPress={onPress} style={styles.boardRow}>
      <ThemedText type="small" style={styles.boardRowLabel}>
        {label}
      </ThemedText>
      {selected ? (
        <ThemedText type="smallBold" style={styles.boardRowCheck}>
          ✓
        </ThemedText>
      ) : null}
    </Pressable>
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
  topBarActions: { flexDirection: 'row', gap: Spacing.four, alignItems: 'center' },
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
  picker: {
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
  },
  boardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.two,
  },
  boardRowLabel: { flex: 1 },
  boardRowCheck: { color: BRAND_ACCENT },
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
  },
  primaryButton: {
    flex: 1,
    backgroundColor: BRAND_ACCENT,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
  },
  secondaryButton: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    borderWidth: 1,
  },
  deleteArmedButton: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
  },
  pressed: { opacity: 0.75 },
});
