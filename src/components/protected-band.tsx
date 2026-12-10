import { SymbolView } from 'expo-symbols';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { ClipRoom } from '@/lib/db';
import { useVault } from '@/lib/vault';

/**
 * The Protected band (Dec 10, 2026): below the summary cards,
 * the two rooms side by side in ONE horizontal row — Femi's
 * layout call. Counts are visible while locked; content never
 * is. The Sensitive card is the dense, text-first treatment
 * (mockup Variation A); the Private panel is the dark Vault
 * treatment (Variation D) whatever the app theme — a vault
 * reads as a vault.
 */
export function ProtectedBand({
  sensitiveCount,
  privateCount,
  onOpen,
}: {
  sensitiveCount: number;
  privateCount: number;
  onOpen: (room: ClipRoom) => void;
}) {
  const theme = useTheme();
  const vault = useVault();
  const locked = vault.status !== 'unlocked';
  return (
    <View style={styles.wrap}>
      <View style={styles.labelRow}>
        <ThemedText style={[styles.label, { color: theme.textSecondary }]}>
          PROTECTED
        </ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          {locked ? 'Locked' : `Auto-locks in ${vault.secondsLeft}s`}
        </ThemedText>
      </View>
      <View style={styles.row}>
        <Pressable
          onPress={() => onOpen('sensitive')}
          style={({ pressed }) => [
            styles.sensitiveCard,
            { backgroundColor: theme.surface, borderColor: theme.border },
            pressed && styles.pressed,
          ]}>
          <View style={styles.cardHead}>
            <SymbolView
              name={{ ios: 'key.fill', android: 'vpn_key', web: 'vpn_key' }}
              size={17}
              tintColor={theme.primary}
            />
            <ThemedText style={styles.cardTitle}>Sensitive</ThemedText>
            <SymbolView
              name={
                locked
                  ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                  : { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
              }
              size={13}
              tintColor={theme.textSecondary}
            />
          </View>
          <ThemedText style={styles.cardCount}>{sensitiveCount}</ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            passwords & keys · expire in 24h
          </ThemedText>
        </Pressable>
        <Pressable
          onPress={() => onOpen('private')}
          style={({ pressed }) => [styles.privateCard, pressed && styles.pressed]}>
          <View style={styles.cardHead}>
            <SymbolView
              name={{ ios: 'eye.slash.fill', android: 'visibility_off', web: 'visibility_off' }}
              size={17}
              tintColor="#E8C476"
            />
            <ThemedText style={[styles.cardTitle, { color: '#F3EDE2' }]}>Private</ThemedText>
            <SymbolView
              name={
                locked
                  ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                  : { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
              }
              size={13}
              tintColor="#B9AC93"
            />
          </View>
          <ThemedText style={[styles.cardCount, { color: '#F3EDE2' }]}>{privateCount}</ThemedText>
          <ThemedText type="small" style={{ color: '#B9AC93' }}>
            photos, videos & files · only yours
          </ThemedText>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three - 2,
    gap: Spacing.two,
  },
  labelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  label: { fontSize: 12, fontWeight: '800', letterSpacing: 0.6 },
  row: { flexDirection: 'row', gap: 9 },
  sensitiveCard: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 16,
    padding: 12,
    gap: 3,
    minHeight: 96,
  },
  privateCard: {
    flex: 1,
    borderRadius: 16,
    padding: 12,
    gap: 3,
    minHeight: 96,
    backgroundColor: '#211D16',
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  cardTitle: { fontSize: 13.5, fontWeight: '800', flex: 1 },
  cardCount: { fontSize: 21, fontWeight: '800', lineHeight: 24 },
  pressed: { opacity: 0.75 },
});
