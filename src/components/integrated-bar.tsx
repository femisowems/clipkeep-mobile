import { useRef, useState, type ComponentProps } from 'react';
import {
  ActivityIndicator,
  Animated,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { router, usePathname } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ManualAddSheet } from '@/components/manual-add-sheet';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useCapture } from '@/lib/capture-context';

/**
 * The capture-integrated bottom bar (Variation C, Dec 10,
 * 2026): one piece of bottom chrome for the whole app —
 * Gallery tab | raised centre capture action | Settings
 * tab — replacing the two-tab bar plus the Gallery's
 * separate capture bar. The header gear went with it:
 * with a Settings tab here, the gear was a duplicate door.
 *
 * The centre action keeps PR #59's swipe-to-arm exactly:
 * swipe right arms a private save (the action transforms
 * into the vault "Save to Private", tap confirms), swipe
 * left or the ✕ disarms, a drag never double-fires as the
 * tap that follows it. The element is narrower than the
 * old full-width button, so the arm threshold scales down
 * with it (72 → 48pt — still a deliberate swipe, roughly
 * a quarter of the action's width, with the same resist
 * past the threshold so the arm point is felt).
 *
 * The action is icon-only (Femi, Dec 10, 2026 — the
 * "Save clipboard" label truncated against the swipe
 * chevrons): a large centred + when idle, a dark lock on
 * vault mustard when armed, and the destination
 * glyph previewed once a drag passes the threshold.
 * The words live in the hint above the bar and in the
 * accessibility label, not on the button.
 *
 * Tapping the centre action opens the Manual Add bottom
 * sheet (Variation B, Dec 10, 2026) — Save clipboard as
 * the primary row, manual kinds in a grid under it. The
 * swipe still arms/disarms exactly as before; opening the
 * sheet while armed keeps the arm until an add lands.
 *
 * Rendered as an overlay by AppTabs (the navigator's own
 * tab bar is hidden); screens pad their scroll content
 * clear of it. Capture state lives in CaptureProvider, so
 * the action works identically from Gallery and Settings.
 */
export function IntegratedBar() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  const { note, showSwipeHint, armed } = useCapture();
  const [sheetOpen, setSheetOpen] = useState(false);
  const onSettings = pathname.startsWith('/settings');

  return (
    <View
      style={[
        styles.bar,
        {
          backgroundColor: theme.surface,
          borderTopColor: theme.border,
          paddingBottom: Math.max(insets.bottom, Spacing.two),
        },
      ]}>
      {note ? (
        <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
          {note}
        </ThemedText>
      ) : showSwipeHint && !armed ? (
        <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
          Swipe the button right for private — the next save lands in your Vault.
        </ThemedText>
      ) : null}
      <View style={styles.row}>
        <BarTab
          label="Gallery"
          icon={{ ios: 'house.fill', android: 'home', web: 'home' }}
          selected={!onSettings}
          onPress={() => {
            if (onSettings) router.navigate('/');
          }}
        />
        <SwipeSaveButton onTap={() => setSheetOpen(true)} />
        <BarTab
          label="Settings"
          icon={{ ios: 'gearshape', android: 'settings', web: 'settings' }}
          selected={onSettings}
          onPress={() => {
            if (!onSettings) router.navigate('/settings');
          }}
        />
      </View>
      <ManualAddSheet visible={sheetOpen} onClose={() => setSheetOpen(false)} />
    </View>
  );
}

function BarTab({
  label,
  icon,
  selected,
  onPress,
}: {
  label: string;
  icon: ComponentProps<typeof SymbolView>['name'];
  selected: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      style={({ pressed }) => [styles.tab, pressed && styles.pressed]}>
      <View
        style={[
          styles.tabIconPill,
          selected && { backgroundColor: theme.badgeBg },
        ]}>
        <SymbolView
          name={icon}
          size={21}
          tintColor={selected ? theme.accentSoft : theme.textSecondary}
        />
      </View>
      <ThemedText
        style={[
          styles.tabLabel,
          { color: selected ? theme.text : theme.textSecondary },
        ]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

const SWIPE_ARM_THRESHOLD = 48;

function SwipeSaveButton({ onTap }: { onTap: () => void }) {
  const theme = useTheme();
  const { armed, capturing, armPrivateSave, disarmPrivateSave } = useCapture();
  const [translateX] = useState(() => new Animated.Value(0));
  const [willToggle, setWillToggle] = useState(false);
  // A drag must never double-fire as the tap that follows it.
  const suppressTapUntil = useRef(0);

  const springBack = () => {
    setWillToggle(false);
    Animated.spring(translateX, {
      toValue: 0,
      useNativeDriver: true,
      bounciness: 6,
      speed: 18,
    }).start();
  };
  const shouldSwipe = (dx: number, dy: number) =>
    !capturing && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4;
  const swipeMove = (dx: number) => {
    // Progress toward toggling: right when idle (arm), left
    // when armed (disarm). Past the threshold the button
    // resists, so the arm point is felt in the drag as well
    // as seen in the glyph swap.
    const direction = armed ? -1 : 1;
    const progress = dx * direction;
    const capped =
      progress > SWIPE_ARM_THRESHOLD
        ? SWIPE_ARM_THRESHOLD + Math.min(16, (progress - SWIPE_ARM_THRESHOLD) * 0.25)
        : Math.max(progress, -18);
    translateX.setValue(capped * direction);
    const will = progress >= SWIPE_ARM_THRESHOLD;
    if (will !== willToggle) setWillToggle(will);
  };
  const swipeRelease = (dx: number) => {
    if (Math.abs(dx) > 12) {
      suppressTapUntil.current = Date.now() + 350;
    }
    const progress = dx * (armed ? -1 : 1);
    if (progress >= SWIPE_ARM_THRESHOLD) {
      if (armed) disarmPrivateSave();
      else armPrivateSave();
    }
    springBack();
  };

  // Raw responder props rather than PanResponder (PR #59's
  // shape): the drag distance is just pageX from the touch
  // start. We only claim the responder once the drag is
  // clearly horizontal, so taps still land on the button
  // and vertical scrolls behind the bar are untouched.
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const dragDx = (pageX: number) => pageX - (touchStart.current?.x ?? pageX);
  const responderProps = {
    onTouchStart: (event: { nativeEvent: { pageX: number; pageY: number } }) => {
      touchStart.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
    },
    onMoveShouldSetResponder: (event: { nativeEvent: { pageX: number; pageY: number } }) =>
      shouldSwipe(
        dragDx(event.nativeEvent.pageX),
        event.nativeEvent.pageY - (touchStart.current?.y ?? event.nativeEvent.pageY),
      ),
    onResponderGrant: () => {
      translateX.stopAnimation();
    },
    onResponderMove: (event: { nativeEvent: { pageX: number } }) => {
      swipeMove(dragDx(event.nativeEvent.pageX));
    },
    onResponderRelease: (event: { nativeEvent: { pageX: number } }) => {
      swipeRelease(dragDx(event.nativeEvent.pageX));
      touchStart.current = null;
    },
    onResponderTerminate: () => {
      springBack();
      touchStart.current = null;
    },
    onResponderTerminationRequest: () => false,
  };

  const handlePress = () => {
    if (Date.now() < suppressTapUntil.current) return;
    onTap();
  };

  // Armed (or about to arm) wears vault mustard with a dark
  // glyph; dragging an armed button past the cancel
  // threshold returns to the idle teal, previewing the
  // disarm. The armed colour is a different hue, not a
  // darker teal: primary → primaryDark was too subtle to
  // read as a state change (Femi, Dec 10, 2026).
  const privatePreview = armed !== willToggle;
  const buttonBg = privatePreview ? theme.vault : theme.primary;
  const buttonFg = privatePreview ? theme.onVault : theme.onPrimary;

  return (
    <View style={styles.swipeWrap} {...responderProps}>
      <View
        style={[
          styles.swipeTrack,
          armed ? styles.swipeTrackEnd : styles.swipeTrackStart,
          { backgroundColor: theme.badgeBg },
        ]}>
        <SymbolView
          name={
            armed
              ? { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
              : { ios: 'lock.fill', android: 'lock', web: 'lock' }
          }
          size={16}
          tintColor={theme.primary}
        />
      </View>
      <Animated.View style={{ transform: [{ translateX }] }}>
        <Pressable
          onPress={handlePress}
          disabled={capturing}
          accessibilityRole="button"
          accessibilityLabel={armed ? 'Add a clip privately' : 'Add a clip'}
          accessibilityHint={
            armed
              ? 'Opens the add sheet; the next add lands in your Private room. Swipe left on this button to cancel.'
              : 'Opens the add sheet to save the clipboard or add a clip by hand. Swipe right on this button to arm a private save.'
          }
          accessibilityActions={
            armed
              ? [{ name: 'disarmPrivateSave', label: 'Cancel private save' }]
              : [{ name: 'armPrivateSave', label: 'Save privately' }]
          }
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'armPrivateSave') armPrivateSave();
            else if (event.nativeEvent.actionName === 'disarmPrivateSave') disarmPrivateSave();
          }}
          style={({ pressed }) => [
            styles.captureButton,
            {
              backgroundColor: buttonBg,
              shadowColor: buttonBg,
            },
            (pressed || capturing) && styles.pressed,
          ]}>
          {capturing ? (
            <ActivityIndicator color={buttonFg} />
          ) : (
            <SymbolView
              name={
                armed
                  ? willToggle
                    ? { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
                    : { ios: 'lock.fill', android: 'lock', web: 'lock' }
                  : willToggle
                    ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                    : { ios: 'plus', android: 'add', web: 'add' }
              }
              size={30}
              tintColor={buttonFg}
            />
          )}
          {!armed && !capturing && !willToggle ? (
            <View style={styles.swipeHintChevrons}>
              <SymbolView
                name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                size={11}
                tintColor={theme.onPrimary}
              />
              <View style={styles.swipeHintChevronOverlap}>
                <SymbolView
                  name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                  size={11}
                  tintColor={theme.onPrimary}
                />
              </View>
            </View>
          ) : null}
        </Pressable>
        {armed && !capturing ? (
          <Pressable
            onPress={disarmPrivateSave}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Cancel private save"
            style={[
              styles.swipeDismiss,
              {
                backgroundColor: privatePreview
                  ? 'rgba(18,33,29,0.16)'
                  : 'rgba(255,255,255,0.18)',
              },
            ]}>
            <SymbolView
              name={{ ios: 'xmark', android: 'close', web: 'close' }}
              size={13}
              tintColor={buttonFg}
            />
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: Spacing.two,
    paddingHorizontal: Spacing.two,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: -4 },
    shadowRadius: 12,
    shadowOpacity: 0.12,
    elevation: 12,
  },
  note: {
    textAlign: 'center',
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.one,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
    paddingVertical: Spacing.one,
  },
  tabIconPill: {
    paddingHorizontal: 18,
    paddingVertical: 3,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabLabel: { fontSize: 11.5, fontWeight: '700' },
  pressed: { opacity: 0.75 },
  // The raised centre action: lifted above the bar's top
  // edge. Icon-only, so it narrows to a pill — the tabs
  // either side get the reclaimed width.
  swipeWrap: {
    position: 'relative',
    width: 128,
    marginTop: -22,
  },
  swipeTrack: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 28,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  swipeTrackStart: { justifyContent: 'flex-start' },
  swipeTrackEnd: { justifyContent: 'flex-end' },
  captureButton: {
    borderRadius: 28,
    minHeight: 56,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 18,
    shadowOpacity: 0.32,
    elevation: 6,
  },
  swipeHintChevrons: {
    position: 'absolute',
    right: 12,
    top: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    opacity: 0.7,
  },
  swipeHintChevronOverlap: { marginLeft: -6 },
  swipeDismiss: {
    position: 'absolute',
    right: 6,
    top: '50%',
    marginTop: -13,
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
});
