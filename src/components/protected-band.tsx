import { SymbolView } from 'expo-symbols';
import type { ComponentProps } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { protectedRoomEnabled, type ClipRoom } from '@/lib/db';
import { useVault, VAULT_COUNTDOWN_VISIBLE_SECONDS } from '@/lib/vault';

/**
 * The Protected slim strip (Variation A, Dec 10, 2026):
 * one compact row — lock · Sensitive n · Private n ·
 * chevron — replacing the two big band cards, which spent
 * a full card row duplicating the edge tab's door. Counts
 * are visible while locked; content never is. Each room
 * segment is its own tap target and opens the full-width
 * drawer onto that room (gate first if locked). Whether
 * the strip shows at all is the Settings → Privacy →
 * Protected access choice.
 */
export function ProtectedStrip({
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

  const segment = (
    room: ClipRoom,
    label: string,
    count: number,
    icon: ComponentProps<typeof SymbolView>['name'],
    tint: string,
  ) => (
    <Pressable
      onPress={() => onOpen(room)}
      // Generous hit area (Session 14, step 14: "can't
      // click the small icon"): the segment stretches the
      // strip's full height and grows into the dead space
      // around it, with hitSlop beyond that.
      hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
      accessibilityRole="button"
      accessibilityLabel={`Open ${label} room, ${count} ${count === 1 ? 'clip' : 'clips'}${
        locked ? ', locked' : `, auto-locks in ${vault.secondsLeft} seconds`
      }`}
      style={({ pressed }) => [styles.segment, pressed && styles.pressed]}>
      <SymbolView name={icon} size={14} tintColor={tint} />
      <ThemedText style={styles.segmentLabel} numberOfLines={1}>
        {label}
      </ThemedText>
      <ThemedText style={styles.segmentCount} numberOfLines={1}>
        {count}
      </ThemedText>
    </Pressable>
  );

  return (
    <View style={styles.wrap}>
      <View
        style={[
          styles.strip,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}>
        <SymbolView
          name={
            locked
              ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
              : { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
          }
          size={14}
          tintColor={locked ? theme.textSecondary : theme.primary}
        />
        {protectedRoomEnabled(vault.protectedRooms, 'sensitive')
          ? segment(
              'sensitive',
              'Sensitive',
              sensitiveCount,
              { ios: 'key.fill', android: 'vpn_key', web: 'vpn_key' },
              theme.primary,
            )
          : null}
        {vault.protectedRooms === 'both' ? (
          <ThemedText themeColor="textSecondary" style={styles.dot}>
            ·
          </ThemedText>
        ) : null}
        {protectedRoomEnabled(vault.protectedRooms, 'private')
          ? segment(
              'private',
              'Private',
              privateCount,
              { ios: 'eye.slash.fill', android: 'visibility_off', web: 'visibility_off' },
              theme.vault,
            )
          : null}
        <View style={styles.spacer} />
        {!locked && vault.secondsLeft <= VAULT_COUNTDOWN_VISIBLE_SECONDS ? (
          <View
            style={styles.countdown}
            accessible
            accessibilityLabel={`Auto-locks in ${vault.secondsLeft} seconds`}>
            <SymbolView
              name={{ ios: 'timer', android: 'timer', web: 'timer' }}
              size={12}
              tintColor={theme.textSecondary}
            />
            <ThemedText
              themeColor="textSecondary"
              style={styles.countdownText}
              numberOfLines={1}>
              {vault.secondsLeft}s
            </ThemedText>
          </View>
        ) : !locked ? (
          <View style={styles.countdownPlaceholder} />
        ) : null}
        <SymbolView
          name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
          size={12}
          tintColor={theme.textSecondary}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.three - 2,
  },
  strip: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: 2,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 8,
    minHeight: 52,
  },
  segment: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    // Full-height, wide tap target without growing the
    // strip: segments share the row's free space instead
    // of hugging their labels.
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 48,
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: 12,
  },
  segmentLabel: { fontSize: 13, fontWeight: '700', flexShrink: 1 },
  segmentCount: { fontSize: 13.5, fontWeight: '800', flexShrink: 0 },
  dot: { fontSize: 14, fontWeight: '800', flexShrink: 0, alignSelf: 'center' },
  spacer: { minWidth: 0 },
  // Compact countdown (timer icon + "55s"): the full
  // "Auto-locks in 55s" ran off the right edge. It yields
  // space before the room labels do (higher flexShrink);
  // the full wording lives in the accessibility label.
  countdown: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 3,
    flexShrink: 2,
    minWidth: 0,
  },
  countdownText: { fontSize: 12, fontWeight: '700', flexShrink: 1 },
  countdownPlaceholder: { width: 42, alignSelf: 'center' },
  pressed: { opacity: 0.65, backgroundColor: 'rgba(127,127,127,0.14)' },
});
