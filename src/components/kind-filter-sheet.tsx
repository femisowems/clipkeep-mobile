import type { ComponentProps } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { SymbolView } from 'expo-symbols';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { KindColors, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { LocalClip } from '@/lib/types';

/**
 * Filter Variation B (Dec 10, 2026): a filter button beside
 * Gallery search opens this bottom sheet of multi-select
 * kind toggles. Toggling applies live to the grid behind
 * the sheet. Counts are the caller's scoped counts — the
 * clips in the current summary-card / board / search scope
 * before kind filtering — so a count predicts what
 * toggling that kind on would show. Protected-room clips
 * are never in that scope (the Gallery's clip list is the
 * open library only), so nothing protected leaks into the
 * counts. Snippets are a summary-card dimension, not a
 * kind toggle. Session-only: the filter is Gallery state,
 * not persisted across relaunch.
 */

export type FilterKind = 'text' | 'link' | 'image' | 'video' | 'file' | 'color';

export const FILTER_KINDS: {
  kind: FilterKind;
  label: string;
  icon: ComponentProps<typeof SymbolView>['name'];
  tint: string;
}[] = [
  {
    kind: 'text',
    label: 'Text',
    icon: { ios: 'textformat', android: 'text_fields', web: 'text_fields' },
    tint: KindColors.text,
  },
  {
    kind: 'link',
    label: 'Links',
    icon: { ios: 'link', android: 'link', web: 'link' },
    tint: KindColors.link,
  },
  {
    kind: 'image',
    label: 'Images',
    icon: { ios: 'photo', android: 'image', web: 'image' },
    tint: KindColors.image,
  },
  {
    kind: 'video',
    label: 'Videos',
    icon: { ios: 'video', android: 'smart_display', web: 'smart_display' },
    tint: KindColors.video,
  },
  {
    kind: 'file',
    label: 'Files',
    icon: { ios: 'doc', android: 'description', web: 'description' },
    tint: KindColors.file,
  },
  {
    kind: 'color',
    label: 'Colours',
    icon: { ios: 'paintpalette', android: 'palette', web: 'palette' },
    tint: '#0F766E',
  },
];

/** The filter kind a clip counts as: phone-only documents
 *  and synced wire files are both Files. */
export function filterKindOf(clip: LocalClip): FilterKind {
  return clip.kind === 'document' || clip.kind === 'file' ? 'file' : clip.kind;
}

export function KindFilterSheet({
  visible,
  counts,
  selected,
  onToggle,
  onClear,
  onClose,
}: {
  visible: boolean;
  counts: Record<FilterKind, number>;
  selected: FilterKind[];
  onToggle: (kind: FilterKind) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.root}>
        <Pressable
          style={styles.backdrop}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close filter sheet"
        />
        <View
          accessibilityViewIsModal
          accessibilityLabel="Filter clips by kind"
          style={[
            styles.sheet,
            {
              backgroundColor: theme.surface,
              borderTopColor: theme.border,
              paddingBottom: Math.max(insets.bottom, Spacing.three),
            },
          ]}>
          <View style={[styles.grabber, { backgroundColor: theme.border }]} />
          <View style={styles.header}>
            <ThemedText type="subtitle" style={styles.title}>
              Filter clips
            </ThemedText>
            {selected.length > 0 ? (
              <Pressable
                onPress={onClear}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Clear kind filter"
                style={styles.headerButton}>
                <ThemedText type="smallBold" style={{ color: theme.accentSoft }}>
                  Clear all
                </ThemedText>
              </Pressable>
            ) : null}
            <Pressable
              onPress={onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={styles.headerButton}>
              <SymbolView
                name={{ ios: 'xmark', android: 'close', web: 'close' }}
                size={18}
                tintColor={theme.textSecondary}
              />
            </Pressable>
          </View>

          {FILTER_KINDS.map((entry) => {
            const isSelected = selected.includes(entry.kind);
            const count = counts[entry.kind];
            return (
              <Pressable
                key={entry.kind}
                onPress={() => onToggle(entry.kind)}
                accessibilityRole="switch"
                accessibilityLabel={`${entry.label}, ${count} ${count === 1 ? 'clip' : 'clips'}`}
                accessibilityState={{ checked: isSelected }}
                style={({ pressed }) => [
                  styles.row,
                  {
                    backgroundColor: isSelected
                      ? theme.badgeBg
                      : theme.backgroundSelected,
                    borderColor: isSelected ? theme.primary : theme.border,
                  },
                  pressed && styles.pressed,
                ]}>
                <SymbolView name={entry.icon} size={21} tintColor={entry.tint} />
                <ThemedText style={styles.rowLabel}>{entry.label}</ThemedText>
                <ThemedText type="small" themeColor="textSecondary" style={styles.rowCount}>
                  {count}
                </ThemedText>
                <View
                  style={[
                    styles.check,
                    {
                      backgroundColor: isSelected ? theme.primary : 'transparent',
                      borderColor: isSelected ? theme.primary : theme.border,
                    },
                  ]}>
                  {isSelected ? (
                    <SymbolView
                      name={{ ios: 'checkmark', android: 'check', web: 'check' }}
                      size={13}
                      tintColor={theme.onPrimary}
                    />
                  ) : null}
                </View>
              </Pressable>
            );
          })}

          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Done filtering"
            style={({ pressed }) => [
              styles.doneButton,
              { backgroundColor: theme.primary },
              pressed && styles.pressed,
            ]}>
            <ThemedText style={[styles.doneLabel, { color: theme.onPrimary }]}>
              Done
            </ThemedText>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
  },
  grabber: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    marginBottom: Spacing.two,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    marginBottom: Spacing.two,
  },
  title: { flex: 1 },
  headerButton: { minHeight: 36, justifyContent: 'center', paddingHorizontal: 4 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: Spacing.three,
    paddingVertical: 13,
    marginBottom: Spacing.two,
  },
  rowLabel: { flex: 1, fontSize: 15, fontWeight: '700' },
  rowCount: { fontWeight: '700' },
  check: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneButton: {
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    minHeight: 52,
    marginTop: Spacing.one,
  },
  doneLabel: { fontSize: 15.5, fontWeight: '800' },
  pressed: { opacity: 0.75 },
});
