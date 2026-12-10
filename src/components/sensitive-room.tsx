import * as Clipboard from 'expo-clipboard';
import { SymbolView } from 'expo-symbols';
import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';

import type { ClipPatch } from '@/components/clip-detail';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { VaultGate } from '@/components/vault-gate';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { SENSITIVE_TTL_SECONDS } from '@/lib/db';
import { verifyKeyAgainstStore } from '@/lib/protected-sync';
import { useVault, VAULT_COUNTDOWN_VISIBLE_SECONDS } from '@/lib/vault';
import { isLocalOnlyClip, type LocalClip } from '@/lib/types';

/**
 * The Sensitive room (Dec 10, 2026) — mockup Variation A: a
 * dense, masked list of the clips the detector caught. Every
 * row is masked until tapped; a tap copies with a 60-second
 * clipboard auto-clear (and only clears if the clipboard
 * still holds that value). Rows carry their expiry chip —
 * the room purges at 24 hours, the Mac's pattern. Nothing
 * renders but silhouettes while the vault is locked.
 */
export function SensitiveRoom({
  clips,
  onBack,
  onOpen,
  onMutate,
  onUnlocked,
  showHeader = true,
  gatePresented = true,
}: {
  clips: LocalClip[];
  onBack: () => void;
  onOpen: (clip: LocalClip) => void;
  onMutate: (clip: LocalClip, patch: ClipPatch) => Promise<LocalClip | null>;
  onUnlocked?: () => Promise<void>;
  /** False inside the Protected drawer, which provides the
   *  shared header, room tabs, and Close control. */
  showHeader?: boolean;
  /** Drawer committed open — the gate's fingerprint
   *  auto-prompt waits for this, not a partial pull. */
  gatePresented?: boolean;
}) {
  const vault = useVault();
  const [note, setNote] = useState<string | null>(null);
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (clearTimer.current) clearTimeout(clearTimer.current);
    },
    [],
  );

  const copy = async (clip: LocalClip) => {
    if (isLocalOnlyClip(clip) || !clip.text) return;
    vault.poke();
    const value = clip.text;
    await Clipboard.setStringAsync(value);
    setNote('Copied — the clipboard clears itself in 60 seconds.');
    if (clearTimer.current) clearTimeout(clearTimer.current);
    clearTimer.current = setTimeout(() => {
      void (async () => {
        try {
          if ((await Clipboard.getStringAsync()) === value) {
            await Clipboard.setStringAsync('');
          }
        } catch {
          // Clipboard unreadable — nothing to clear.
        }
      })();
    }, 60_000);
  };

  return (
    <View style={styles.wrap}>
      {showHeader ? <RoomHeader title="Sensitive" onBack={onBack} /> : null}
      {vault.status !== 'unlocked' ? (
        <VaultGate
          roomName="The Sensitive room"
          presented={gatePresented}
          onUnlocked={onUnlocked}
          verifyPassphrase={verifyKeyAgainstStore}
        />
      ) : (
        <ScrollView contentContainerStyle={styles.list}>
          {note ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              {note}
            </ThemedText>
          ) : null}
          {clips.length === 0 ? (
            <View style={styles.empty}>
              <ThemedText type="subtitle">Nothing here yet</ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.emptyText}>
                When you save something that looks like a password, token, or key, it lands here
                instead of your open history — and deletes itself after 24 hours.
              </ThemedText>
            </View>
          ) : (
            clips.map((clip) => (
              <SensitiveRow
                key={clip.id}
                clip={clip}
                onCopy={() => void copy(clip)}
                onOpen={() => {
                  vault.poke();
                  onOpen(clip);
                }}
                onDelete={() => void onMutate(clip, { deleted: true })}
              />
            ))
          )}
          <ThemedText type="small" themeColor="textSecondary" style={styles.footer}>
            Sensitive clips sync encrypted under your vault key — your other devices hold them
            sealed until you unlock there.
          </ThemedText>
        </ScrollView>
      )}
    </View>
  );
}

function expiryLabel(clip: LocalClip): string {
  const remaining = clip.createdAt + SENSITIVE_TTL_SECONDS - Date.now() / 1000;
  if (remaining <= 0) return 'expiring…';
  const hours = Math.floor(remaining / 3600);
  if (hours >= 1) return `expires in ${hours}h`;
  const minutes = Math.max(1, Math.floor(remaining / 60));
  return `expires in ${minutes}m`;
}

function kindLabel(clip: LocalClip): string {
  if (clip.kind === 'video') return 'Video';
  if (clip.kind === 'document') return 'Document';
  switch (clip.kind) {
    case 'link':
      return 'Link';
    case 'color':
      return 'Colour';
    case 'image':
      return 'Image';
    case 'file':
      return 'File';
    default:
      return 'Text';
  }
}

function SensitiveRow({
  clip,
  onCopy,
  onOpen,
  onDelete,
}: {
  clip: LocalClip;
  onCopy: () => void;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const theme = useTheme();
  const [confirming, setConfirming] = useState(false);
  const sealed = !isLocalOnlyClip(clip) && clip.protected !== undefined;
  const canCopy = !isLocalOnlyClip(clip) && !!clip.text;
  return (
    <ThemedView type="surface" style={[styles.row, { borderColor: theme.border }]}>
      <Pressable onPress={canCopy ? onCopy : onOpen} style={styles.rowMain}>
        <View style={styles.rowTop}>
          <ThemedText type="smallBold">{kindLabel(clip)}</ThemedText>
          <View style={[styles.chip, { backgroundColor: theme.badgeBg }]}>
            <ThemedText type="small" style={{ color: theme.badgeText }}>
              {expiryLabel(clip)}
            </ThemedText>
          </View>
        </View>
        <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
          {sealed
            ? 'Sealed — waiting for the vault key to open it'
            : canCopy
              ? '•••••••••••• — tap to copy'
              : 'Sealed content'}
        </ThemedText>
      </Pressable>
      <Pressable onPress={onOpen} hitSlop={8} style={styles.rowButton}>
        <ThemedText type="smallBold" themeColor="textSecondary">
          View
        </ThemedText>
      </Pressable>
      <Pressable
        onPress={() => {
          if (confirming) onDelete();
          else setConfirming(true);
        }}
        hitSlop={8}
        style={styles.rowButton}>
        <ThemedText
          type="smallBold"
          style={{ color: confirming ? theme.onPrimary : theme.danger }}>
          {confirming ? 'Sure?' : 'Delete'}
        </ThemedText>
      </Pressable>
    </ThemedView>
  );
}

export function RoomHeader({ title, onBack }: { title: string; onBack: () => void }) {
  const theme = useTheme();
  const vault = useVault();
  return (
    <View style={styles.header}>
      <Pressable onPress={onBack} hitSlop={10} style={styles.headerSide}>
        <SymbolView
          name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }}
          size={20}
          tintColor={theme.text}
        />
      </Pressable>
      <ThemedText style={styles.headerTitle}>{title}</ThemedText>
      {vault.status === 'unlocked' ? (
        <Pressable
          onPress={vault.lock}
          hitSlop={10}
          style={[styles.lockChip, { borderColor: theme.border }]}>
          <SymbolView
            name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            size={12}
            tintColor={theme.textSecondary}
          />
          <ThemedText type="small" themeColor="textSecondary">
            {vault.secondsLeft <= VAULT_COUNTDOWN_VISIBLE_SECONDS
              ? `${vault.secondsLeft}s · Lock`
              : 'Lock'}
          </ThemedText>
        </Pressable>
      ) : (
        <View style={styles.headerSide} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.two,
  },
  headerSide: { width: 44 },
  headerTitle: { fontSize: 16, fontWeight: '800', flex: 1 },
  lockChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  list: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three,
    gap: Spacing.two,
  },
  note: { textAlign: 'center' },
  row: {
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  rowMain: { flex: 1, gap: 3 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  chip: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  rowButton: { paddingVertical: 6, paddingHorizontal: 4 },
  empty: {
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.six,
  },
  emptyText: { textAlign: 'center', lineHeight: 20 },
  footer: { textAlign: 'center', lineHeight: 18, paddingTop: Spacing.two },
});
