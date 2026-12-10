import * as Clipboard from 'expo-clipboard';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, TextInput, View } from 'react-native';

import type { ClipPatch } from '@/components/clip-detail';
import { BRAND_ACCENT } from '@/components/sign-in';
import { SnippetFill } from '@/components/snippet-fill';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { getSnippetName, protectedRoomEnabled, type BoardCount } from '@/lib/db';
import { useVault } from '@/lib/vault';
import { askedPlaceholders, autoValues, resolveSnippet } from '@/lib/snippets';
import { openDocument } from '@/lib/document';
import { isDocumentClip, isLocalOnlyClip, type LocalClip } from '@/lib/types';

/**
 * The Clip actions sheet (Design C): opened from a tile's ⋯
 * button or a long-press. Copy (or Fill in for snippets) /
 * Pin / Move to board / Delete — the same mutations the detail
 * view performs, through the Gallery's mutate path. "Move to
 * board" swaps the sheet to the board list, mirroring the
 * detail view's picker.
 */
export function ClipActions({
  clip,
  boards,
  onMutate,
  onClose,
  onFeedback,
  room = null,
}: {
  clip: LocalClip | null;
  boards: BoardCount[];
  onMutate: (clip: LocalClip, patch: ClipPatch) => Promise<LocalClip | null>;
  onClose: () => void;
  /** Mockup-toast equivalent: the Gallery surfaces these in
   *  its note line after the sheet closes (Pinned / Moved to …). */
  onFeedback?: (message: string) => void;
  /** The Protected room this clip lives in, if any (a store
   *  column the Gallery reads) — decides which room rows the
   *  sheet offers. */
  room?: import('@/lib/db').ClipRoom | null;
}) {
  const theme = useTheme();
  const vault = useVault();
  const [page, setPage] = useState<'actions' | 'boards'>('actions');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fillOpen, setFillOpen] = useState(false);
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState('');
  const [snippetName, setSnippetName] = useState('');

  const clipId = clip?.id;

  // The profile name decides whether a snippet asks questions
  // or resolves instantly — same read the detail view does.
  useEffect(() => {
    if (!clipId) return;
    let cancelled = false;
    getSnippetName()
      .then((name) => {
        if (!cancelled) setSnippetName(name);
      })
      .catch(() => {
        // No stored name — {myName} asks, as in the detail view.
      });
    return () => {
      cancelled = true;
    };
  }, [clipId]);

  // Sheet state belongs to one clip only — reset when it changes
  // (the render-time adjustment pattern, not an effect).
  const [armClipId, setArmClipId] = useState(clipId);
  if (clipId !== armClipId) {
    setArmClipId(clipId);
    setPage('actions');
    setConfirmingDelete(false);
    setCopied(false);
    setFillOpen(false);
    setCreatingBoard(false);
    setNewBoardName('');
  }

  if (!clip) return null;

  const copyText =
    isLocalOnlyClip(clip) || clip.kind === 'file'
      ? null
      : clip.kind === 'image'
        ? (clip.ocrText ?? null)
        : (clip.text ?? null);
  const isSnippetClip =
    !isLocalOnlyClip(clip) &&
    clip.isSnippet === true &&
    (clip.kind === 'text' || clip.kind === 'link') &&
    !!clip.text;
  const snippetAsked =
    isSnippetClip && !isLocalOnlyClip(clip)
      ? askedPlaceholders(clip.text!, snippetName || undefined)
      : [];

  const finishCopy = () => {
    setCopied(true);
    setTimeout(onClose, 650);
  };

  const copy = async () => {
    if (isLocalOnlyClip(clip)) return;
    if (isSnippetClip) {
      if (snippetAsked.length > 0) {
        setFillOpen(true);
        return;
      }
      // Nothing to ask — resolve the autos and copy at once,
      // exactly as the detail view's primary action does.
      let current = '';
      try {
        current = (await Clipboard.hasStringAsync()) ? await Clipboard.getStringAsync() : '';
      } catch {
        // No readable clipboard text — {clipboard} resolves empty.
      }
      await Clipboard.setStringAsync(
        resolveSnippet(clip.text!, {}, autoValues(current, new Date(), snippetName || undefined)),
      );
      finishCopy();
      return;
    }
    if (!copyText) return;
    await Clipboard.setStringAsync(copyText);
    finishCopy();
  };

  const chooseBoard = async (board: string | null) => {
    await onMutate(clip, { board });
    onFeedback?.(board ? `Moved to ${board}` : 'Removed from board');
    onClose();
  };

  // The mockup sheet's peek line: what the clip is, in one line.
  const peek =
    clip.kind === 'link'
      ? (clip.linkTitle ?? clip.text ?? '')
      : clip.kind === 'color'
        ? (clip.text ?? '')
        : clip.kind === 'image'
          ? clip.ocrText
            ? `Image — ${clip.ocrText.split('\n')[0]}`
            : 'Image clip'
          : clip.kind === 'file'
            ? (clip.file?.name ?? '')
            : clip.kind === 'video'
              ? `Video — ${clip.video.name}`
              : clip.kind === 'document'
                ? clip.document.name
                : (clip.text ?? '');

  const createBoard = async () => {
    const name = newBoardName.trim();
    if (!name) return;
    await chooseBoard(name);
  };

  return (
    <>
      <Modal visible transparent animationType="slide" onRequestClose={onClose}>
        <Pressable style={styles.backdrop} onPress={onClose}>
          <Pressable
            style={[styles.sheet, { backgroundColor: theme.surface }]}
            onPress={() => {}}>
            <View style={[styles.grabBar, { backgroundColor: theme.backgroundSelected }]} />
            {page === 'actions' ? (
              <>
                <ThemedText style={styles.sheetTitle}>Clip actions</ThemedText>
                {peek ? (
                  <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                    {peek}
                  </ThemedText>
                ) : null}
                {isSnippetClip || copyText ? (
                  <ActionRow
                    icon={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
                    label={
                      copied
                        ? 'Copied ✓'
                        : isSnippetClip && snippetAsked.length > 0
                          ? 'Fill in'
                          : 'Copy'
                    }
                    tint={theme.primary}
                    onPress={copy}
                  />
                ) : null}
                {isDocumentClip(clip) ? (
                  <ActionRow
                    icon={{
                      ios: 'arrow.up.forward.app',
                      android: 'open_in_new',
                      web: 'open_in_new',
                    }}
                    label="Open"
                    tint={theme.primary}
                    onPress={async () => {
                      const result = await openDocument(clip);
                      if (result.status !== 'opened') onFeedback?.(result.message);
                      onClose();
                    }}
                  />
                ) : null}
                <ActionRow
                  icon={{ ios: 'pin', android: 'push_pin', web: 'push_pin' }}
                  label={clip.pinned ? 'Unpin' : 'Pin'}
                  tint={theme.primary}
                  onPress={async () => {
                    await onMutate(clip, { pinned: !clip.pinned });
                    onFeedback?.(clip.pinned ? 'Unpinned' : 'Pinned');
                    onClose();
                  }}
                />
                <ActionRow
                  icon={{ ios: 'square.grid.2x2', android: 'grid_view', web: 'grid_view' }}
                  label="Move to board"
                  detail={clip.board ?? undefined}
                  tint={theme.primary}
                  onPress={() => setPage('boards')}
                />
                {room === 'private' ? (
                  <ActionRow
                    icon={{ ios: 'lock.open', android: 'lock_open', web: 'lock_open' }}
                    label="Remove from Private"
                    detail={
                      (clip.kind === 'video' || clip.kind === 'document') && clip.rev > 0
                        ? 'Deletes the Private copy on your other devices'
                        : undefined
                    }
                    tint={theme.primary}
                    onPress={async () => {
                      await onMutate(clip, { room: null });
                      onFeedback?.(
                        (clip.kind === 'video' || clip.kind === 'document') && clip.rev > 0
                          ? 'Back in your open history — Private copy removed from your other devices'
                          : 'Back in your open history',
                      );
                      onClose();
                    }}
                  />
                ) : room === 'sensitive' ? (
                  <ActionRow
                    icon={{ ios: 'lock.open', android: 'lock_open', web: 'lock_open' }}
                    label="Remove from Sensitive"
                    tint={theme.primary}
                    onPress={async () => {
                      await onMutate(clip, { room: null });
                      onFeedback?.('Back in your open history');
                      onClose();
                    }}
                  />
                ) : (
                  <>
                    {(clip.kind === 'image' || clip.kind === 'file' || clip.kind === 'video' || clip.kind === 'document') &&
                    protectedRoomEnabled(vault.protectedRooms, 'private') ? (
                      <ActionRow
                        icon={{ ios: 'eye.slash', android: 'visibility_off', web: 'visibility_off' }}
                        label="Move to Private"
                        tint={theme.primary}
                        onPress={async () => {
                          await onMutate(clip, { room: 'private' });
                          onFeedback?.('Moved to your Private vault');
                          onClose();
                        }}
                      />
                    ) : null}
                    {(clip.kind === 'text' || clip.kind === 'link' || clip.kind === 'color') &&
                    protectedRoomEnabled(vault.protectedRooms, 'sensitive') ? (
                      <ActionRow
                        icon={{ ios: 'key', android: 'vpn_key', web: 'vpn_key' }}
                        label="Move to Sensitive"
                        tint={theme.primary}
                        onPress={async () => {
                          await onMutate(clip, { room: 'sensitive' });
                          onFeedback?.('Moved to your Sensitive room');
                          onClose();
                        }}
                      />
                    ) : null}
                  </>
                )}
                <Pressable
                  onPress={async () => {
                    if (confirmingDelete) {
                      await onMutate(clip, { deleted: true });
                      onFeedback?.('Deleted');
                      onClose();
                    } else {
                      setConfirmingDelete(true);
                    }
                  }}
                  style={({ pressed }) => [
                    styles.row,
                    confirmingDelete && { backgroundColor: theme.danger },
                    pressed && styles.pressed,
                  ]}>
                  <SymbolView
                    name={{ ios: 'trash', android: 'delete', web: 'delete' }}
                    size={19}
                    tintColor={confirmingDelete ? theme.onPrimary : theme.danger}
                  />
                  <ThemedText
                    type="smallBold"
                    style={{
                      color: confirmingDelete ? theme.onPrimary : theme.danger,
                    }}>
                    {confirmingDelete ? 'Confirm delete' : 'Delete'}
                  </ThemedText>
                </Pressable>
              </>
            ) : (
              <>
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
                {creatingBoard ? (
                  <View style={styles.newBoardRow}>
                    <TextInput
                      value={newBoardName}
                      onChangeText={setNewBoardName}
                      placeholder="New board name"
                      placeholderTextColor={theme.textSecondary}
                      style={[
                        styles.newBoardInput,
                        { color: theme.text, borderColor: theme.border },
                      ]}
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
                  </View>
                ) : (
                  <Pressable onPress={() => setCreatingBoard(true)} style={styles.row}>
                    <ThemedText type="smallBold" style={{ color: theme.accentSoft }}>
                      ＋ New board
                    </ThemedText>
                  </Pressable>
                )}
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>
      <SnippetFill clip={fillOpen && !isLocalOnlyClip(clip) ? clip : null} onClose={() => { setFillOpen(false); onClose(); }} />
    </>
  );
}

function ActionRow({
  icon,
  label,
  detail,
  tint,
  onPress,
}: {
  icon: React.ComponentProps<typeof SymbolView>['name'];
  label: string;
  /** Right-aligned muted value (the mockup shows the current
   *  board name on the Move to board row). */
  detail?: string;
  tint: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
      <SymbolView name={icon} size={19} tintColor={tint} />
      <ThemedText type="smallBold" style={styles.actionLabel}>
        {label}
      </ThemedText>
      {detail ? (
        <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
          {detail}
        </ThemedText>
      ) : null}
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
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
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

const styles = StyleSheet.create({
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
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingVertical: 11,
    borderRadius: 10,
    paddingHorizontal: Spacing.two,
  },
  boardRowLabel: { flex: 1, fontSize: 14.5, fontWeight: '700' },
  actionLabel: { flex: 1 },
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
  pressed: { opacity: 0.75 },
});
