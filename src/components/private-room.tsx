import { FlatList, StyleSheet, View } from 'react-native';

import { ClipTile } from '@/components/clip-tile';
import { RoomHeader } from '@/components/sensitive-room';
import { ThemedText } from '@/components/themed-text';
import { VaultGate } from '@/components/vault-gate';
import { Spacing } from '@/constants/theme';
import type { TokenProvider } from '@/lib/api';
import { verifyKeyAgainstStore } from '@/lib/protected-sync';
import { useVault } from '@/lib/vault';
import type { LocalClip } from '@/lib/types';

/**
 * The Private room (Dec 10, 2026) — mockup Variation D, "The
 * Vault": user-marked private media and files in a media
 * mosaic. Same tiles as the open grid (they are kind-agnostic
 * — video clips included, with the full-media viewer behind
 * the same tap), but the room renders NOTHING of them while
 * locked: no thumbnails, no names, only the gate. Tiles open
 * the shared detail view; the ⋯ sheet carries Remove from
 * Private alongside the usual actions.
 */
export function PrivateRoom({
  clips,
  tokens,
  onBack,
  onOpen,
  onActions,
  onUnlocked,
  showHeader = true,
  gatePresented = true,
}: {
  clips: LocalClip[];
  tokens: TokenProvider;
  onBack: () => void;
  onOpen: (clip: LocalClip) => void;
  onActions: (clip: LocalClip) => void;
  onUnlocked?: () => Promise<void>;
  /** False inside the Protected drawer, which provides the
   *  shared header, room tabs, and Close control. */
  showHeader?: boolean;
  /** Drawer committed open — the gate's fingerprint
   *  auto-prompt waits for this, not a partial pull. */
  gatePresented?: boolean;
}) {
  const vault = useVault();
  return (
    <View style={styles.wrap}>
      {showHeader ? <RoomHeader title="Private" onBack={onBack} /> : null}
      {vault.status !== 'unlocked' ? (
        <VaultGate
          roomName="The Private vault"
          presented={gatePresented}
          onUnlocked={onUnlocked}
          verifyPassphrase={verifyKeyAgainstStore}
        />
      ) : (
        <FlatList
          data={clips}
          keyExtractor={(clip) => clip.id}
          numColumns={2}
          columnWrapperStyle={styles.row}
          contentContainerStyle={styles.grid}
          onTouchStart={() => vault.poke()}
          renderItem={({ item }) => (
            <ClipTile clip={item} tokens={tokens} onPress={onOpen} onActions={onActions} />
          )}
          ListEmptyComponent={
            <View style={styles.empty}>
              <ThemedText type="subtitle">The vault is empty</ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.emptyText}>
                Mark any image, video, or file clip “Move to Private” from its ⋯ menu — or swipe
                the Save button right on the capture bar to arm a private save — and it will live
                here, behind the gate, instead of your open history.
              </ThemedText>
            </View>
          }
          ListFooterComponent={
            clips.length > 0 ? (
              <ThemedText type="small" themeColor="textSecondary" style={styles.footer}>
                Private clips — including videos and documents up to 200 MB — sync encrypted
                under your vault key. Large files may take a while, and wait for Wi-Fi when
                Wi-Fi-only sync is on. Deleting a clip removes it from your devices; the
                encrypted cloud copy isn’t erased right away.
              </ThemedText>
            ) : undefined
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  grid: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three,
    gap: 10,
    flexGrow: 1,
  },
  row: { gap: 10 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.six,
  },
  emptyText: { textAlign: 'center', lineHeight: 20 },
  footer: { textAlign: 'center', lineHeight: 18, paddingTop: Spacing.two },
});
