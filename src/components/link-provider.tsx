import * as Linking from 'expo-linking';
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { Fonts, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { linkEngine } from '@/lib/link/engine';

/**
 * Device linking's app-wide presence: starts the engine
 * with the signed-in app (sync while open, auto-connect to
 * pinned peers on this Wi-Fi), routes clipkeep://link QR
 * deep links into the enter-code flow, and surfaces the
 * confirm-words modal wherever the user is when a pairing
 * reaches the confirmation step — the other device may
 * have initiated while this phone was on the Gallery.
 */
export function LinkProvider({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const snapshot = useSyncExternalStore(linkEngine.subscribe, linkEngine.getSnapshot);

  useEffect(() => {
    void linkEngine.start();
    void Linking.getInitialURL().then((url) => {
      if (url) void linkEngine.handleCodeLink(url);
    });
    const subscription = Linking.addEventListener('url', ({ url }) => {
      void linkEngine.handleCodeLink(url);
    });
    return () => subscription.remove();
  }, []);

  const pairing = snapshot.pairing;
  const confirming = pairing?.phase === 'confirmWords';

  return (
    <>
      {children}
      <Modal
        visible={confirming}
        transparent
        animationType="slide"
        onRequestClose={() => void linkEngine.rejectPairing()}>
        <View style={styles.sheetRoot}>
          <View
            accessibilityViewIsModal
            accessibilityLabel="Confirm linking"
            style={[
              styles.sheet,
              {
                backgroundColor: theme.surface,
                borderTopColor: theme.border,
                paddingBottom: insets.bottom + Spacing.three,
              },
            ]}>
            <ThemedText style={styles.title}>
              Link with {pairing?.peerName ?? 'this device'}?
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Both screens should show the same four words. Only confirm if they
              match exactly — this is what proves you are linking to your device
              and not something else on this Wi-Fi.
            </ThemedText>
            <View style={styles.words}>
              {(pairing?.words ?? []).map((word) => (
                <View
                  key={word}
                  style={[styles.wordChip, { borderColor: theme.border, backgroundColor: theme.background }]}>
                  <ThemedText style={styles.word}>{word}</ThemedText>
                </View>
              ))}
            </View>
            <ThemedText type="small" themeColor="textSecondary">
              {pairing?.localConfirmed
                ? 'Confirmed here — waiting for the other device to confirm too.'
                : pairing?.peerConfirmed
                  ? 'The other device confirmed. Confirm here to finish linking.'
                  : 'Confirm on both devices to finish linking.'}
            </ThemedText>
            <View style={styles.actionRow}>
              <Pressable
                onPress={() => void linkEngine.confirmPairing()}
                disabled={pairing?.localConfirmed}
                accessibilityRole="button"
                accessibilityLabel="Words match, confirm linking"
                style={[
                  styles.confirmButton,
                  { backgroundColor: theme.primary },
                  pairing?.localConfirmed && styles.pressed,
                ]}>
                <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
                  Words match — link
                </ThemedText>
              </Pressable>
              <Pressable
                onPress={() => void linkEngine.rejectPairing()}
                accessibilityRole="button"
                accessibilityLabel="Reject linking"
                style={styles.rejectButton}>
                <ThemedText type="smallBold" style={{ color: theme.danger }}>
                  Reject
                </ThemedText>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  sheetRoot: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    padding: Spacing.three,
    gap: Spacing.three,
  },
  title: { ...TypeScale.rowTitle, fontSize: 17 },
  words: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  wordChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  word: { fontFamily: Fonts.mono, fontSize: 16, fontWeight: '700' },
  actionRow: { flexDirection: 'row', gap: Spacing.three, alignItems: 'center' },
  confirmButton: {
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  rejectButton: { paddingHorizontal: 12, paddingVertical: 12 },
  pressed: { opacity: 0.55 },
});
