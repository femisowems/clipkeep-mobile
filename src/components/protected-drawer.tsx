import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Animated,
  BackHandler,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { protectedRoomEnabled, type ClipRoom } from '@/lib/db';
import { useVault, VAULT_COUNTDOWN_VISIBLE_SECONDS } from '@/lib/vault';

/**
 * Variation B (Dec 10, 2026): the full-width Protected edge
 * drawer. A visible tab, inset from the extreme right edge so
 * Android's system back gesture keeps the outermost strip,
 * pulls the Protected area across the whole screen while the
 * Gallery parallaxes back underneath. The slim strip's tap
 * entries open the same drawer to a chosen room. Whether
 * the tab shows at all is the Settings → Privacy →
 * Protected access choice; when it shows, it can be dragged
 * up/down along the edge to reposition (persisted), while a
 * horizontal pull still opens — movement axis decides.
 *
 * This component is navigation only: the room passed as
 * `children` owns the gate and interior exactly as shipped.
 * The drawer unmounts after closing, so protected content is
 * not left rendered behind the Gallery.
 */

type TouchSample = { x: number; t: number };
type TouchTrack = {
  x: number;
  y: number;
  startProgress: number;
  samples: TouchSample[];
};

const FLICK_VELOCITY = 0.45; // px/ms
const TAB_HEIGHT = 96;
/** Travel bounds for the movable tab: below the Gallery
 *  header, above the integrated bar overlay. */
const TAB_MIN_TOP = 110;
const TAB_BOTTOM_CLEARANCE = 216; // bar overlay + tab + margin

function rubberBand(progress: number): number {
  if (progress < 0) return progress * 0.18;
  if (progress > 1) return 1 + (progress - 1) * 0.18;
  return progress;
}

function velocityX(track: TouchTrack | null): number {
  if (!track || track.samples.length < 2) return 0;
  const last = track.samples[track.samples.length - 1];
  const first = track.samples.find((sample) => last.t - sample.t <= 120) ?? track.samples[0];
  const elapsed = last.t - first.t;
  return elapsed > 0 ? (last.x - first.x) / elapsed : 0;
}

export function ProtectedDrawer({
  open,
  mounted,
  room,
  onRoomChange,
  onOpen,
  onClose,
  progress,
  sensitiveCount,
  privateCount,
  showHint,
  showEdgeTab,
  edgeTabPosition,
  onEdgeTabPositionChange,
  backEnabled,
  onMountedChange,
  children,
}: {
  open: boolean;
  mounted: boolean;
  room: ClipRoom;
  onRoomChange: (room: ClipRoom) => void;
  onOpen: () => void;
  onClose: () => void;
  progress: Animated.Value;
  sensitiveCount: number;
  privateCount: number;
  showHint: boolean;
  /** Settings → Privacy → Protected access: false hides the
   *  tab entirely (strip-only / none). The drawer itself is
   *  unaffected — other doors still open it. */
  showEdgeTab: boolean;
  /** Tab top edge as a fraction of window height. */
  edgeTabPosition: number;
  onEdgeTabPositionChange: (fraction: number) => void;
  backEnabled: boolean;
  onMountedChange: (mounted: boolean) => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  const vault = useVault();
  const { width, height } = useWindowDimensions();
  const [hintX] = useState(() => new Animated.Value(0));
  const initialTabTop = Math.max(
    TAB_MIN_TOP,
    Math.min(height - TAB_BOTTOM_CLEARANCE, edgeTabPosition * height),
  );
  const [tabTop] = useState(() => new Animated.Value(initialTabTop));
  const progressRef = useRef(open ? 1 : 0);
  const prevOpenRef = useRef(open);
  const pendingVelocityRef = useRef(0);
  const tabTouchRef = useRef<TouchTrack | null>(null);
  const tabModeRef = useRef<'open' | 'move' | null>(null);
  const tabTopRef = useRef(initialTabTop);
  const tabDragStartTopRef = useRef(0);
  const drawerTouchRef = useRef<TouchTrack | null>(null);
  const suppressTabTapUntilRef = useRef(0);

  const clampTabTop = useCallback(
    (top: number) =>
      Math.max(TAB_MIN_TOP, Math.min(height - TAB_BOTTOM_CLEARANCE, top)),
    [height],
  );

  // Keep the tab at its persisted position (and follow
  // rotation/resize) whenever it isn't being dragged.
  useEffect(() => {
    if (tabModeRef.current === 'move') return;
    const top = clampTabTop(edgeTabPosition * height);
    tabTopRef.current = top;
    tabTop.setValue(top);
  }, [edgeTabPosition, height, clampTabTop, tabTop]);

  useEffect(() => {
    const id = progress.addListener(({ value }) => {
      progressRef.current = value;
    });
    return () => progress.removeListener(id);
  }, [progress]);

  const springTo = useCallback(
    (target: 0 | 1, velocity = 0, done?: () => void) => {
      progress.stopAnimation();
      Animated.spring(progress, {
        toValue: target,
        velocity,
        stiffness: 215,
        damping: 27,
        mass: 0.92,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) done?.();
      });
    },
    [progress],
  );

  // Animate only on an actual open/close transition. A drag
  // that has not crossed the threshold leaves `open` false and
  // settles itself in the release handler below.
  useEffect(() => {
    if (prevOpenRef.current === open) return;
    prevOpenRef.current = open;
    const velocity = pendingVelocityRef.current;
    pendingVelocityRef.current = 0;
    if (open) {
      springTo(1, velocity);
    } else {
      springTo(0, velocity, () => onMountedChange(false));
    }
  }, [open, springTo, onMountedChange]);

  // Android back closes the drawer instead of leaving the
  // screen. The parent disables this while a clip detail or
  // actions sheet is above the drawer, so back reaches that
  // surface first.
  useEffect(() => {
    if (!open || !backEnabled) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [open, backEnabled, onClose]);

  // One-time nudge: the tab breathes left until the drawer
  // has been opened once (the parent persists that fact).
  useEffect(() => {
    if (!showHint || !showEdgeTab || open) return;
    const nudge = Animated.loop(
      Animated.sequence([
        Animated.delay(700),
        Animated.timing(hintX, { toValue: -12, duration: 420, useNativeDriver: true }),
        Animated.timing(hintX, { toValue: 0, duration: 420, useNativeDriver: true }),
        Animated.delay(1500),
      ]),
    );
    nudge.start();
    return () => {
      nudge.stop();
      hintX.setValue(0);
    };
  }, [showHint, showEdgeTab, open, hintX]);

  const beginTrack = (event: GestureResponderEvent): TouchTrack => {
    const { pageX, pageY } = event.nativeEvent;
    return {
      x: pageX,
      y: pageY,
      startProgress: progressRef.current,
      samples: [{ x: pageX, t: Date.now() }],
    };
  };

  const moveTrack = (track: TouchTrack, event: GestureResponderEvent) => {
    const now = Date.now();
    track.samples.push({ x: event.nativeEvent.pageX, t: now });
    track.samples = track.samples.filter((sample) => now - sample.t <= 180);
    const dx = event.nativeEvent.pageX - track.x;
    const raw = track.startProgress - dx / Math.max(width, 1);
    const next = rubberBand(raw);
    progressRef.current = next;
    progress.setValue(next);
    return { dx, raw };
  };

  const isHorizontal = (track: TouchTrack | null, event: GestureResponderEvent) => {
    if (!track) return false;
    const dx = event.nativeEvent.pageX - track.x;
    const dy = event.nativeEvent.pageY - track.y;
    return Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.35;
  };

  // The tab has two gestures, decided by movement axis on
  // the first clear travel: horizontal-left pulls the
  // drawer open; vertical drags the tab itself up/down the
  // edge to reposition it (persisted on release). Capture
  // phase so a vertical reposition never scrolls the
  // Gallery underneath; taps are untouched either way.
  const tabResponderProps = {
    onTouchStart: (event: GestureResponderEvent) => {
      tabTouchRef.current = beginTrack(event);
      tabModeRef.current = null;
    },
    onMoveShouldSetResponderCapture: (event: GestureResponderEvent) => {
      const track = tabTouchRef.current;
      if (!track || open) return false;
      const dx = event.nativeEvent.pageX - track.x;
      const dy = event.nativeEvent.pageY - track.y;
      if (dx < -8 && isHorizontal(track, event)) {
        tabModeRef.current = 'open';
        return true;
      }
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx) * 1.35) {
        tabModeRef.current = 'move';
        return true;
      }
      return false;
    },
    onResponderGrant: () => {
      if (tabModeRef.current === 'move') {
        tabDragStartTopRef.current = tabTopRef.current;
        return;
      }
      progress.stopAnimation();
      onMountedChange(true);
    },
    onResponderMove: (event: GestureResponderEvent) => {
      const track = tabTouchRef.current;
      if (!track) return;
      if (tabModeRef.current === 'move') {
        const dy = event.nativeEvent.pageY - track.y;
        const top = clampTabTop(tabDragStartTopRef.current + dy);
        tabTopRef.current = top;
        tabTop.setValue(top);
        return;
      }
      moveTrack(track, event);
    },
    onResponderRelease: (event: GestureResponderEvent) => {
      const track = tabTouchRef.current;
      const mode = tabModeRef.current;
      tabTouchRef.current = null;
      tabModeRef.current = null;
      if (!track) return;
      if (mode === 'move') {
        suppressTabTapUntilRef.current = Date.now() + 350;
        onEdgeTabPositionChange(tabTopRef.current / Math.max(height, 1));
        return;
      }
      const { dx, raw } = moveTrack(track, event);
      if (Math.abs(dx) > 10) suppressTabTapUntilRef.current = Date.now() + 350;
      const vx = velocityX(track);
      if (raw > 0.5 || vx < -FLICK_VELOCITY) {
        // Progress rises as the finger moves left.
        pendingVelocityRef.current = (-vx * 1000) / Math.max(width, 1);
        onOpen();
      } else {
        springTo(0, (-vx * 1000) / Math.max(width, 1), () => onMountedChange(false));
      }
    },
    onResponderTerminate: () => {
      const mode = tabModeRef.current;
      tabTouchRef.current = null;
      tabModeRef.current = null;
      if (mode === 'move') {
        // Interrupted reposition: back to the persisted spot.
        const top = clampTabTop(edgeTabPosition * height);
        tabTopRef.current = top;
        tabTop.setValue(top);
        return;
      }
      if (!open) springTo(0, 0, () => onMountedChange(false));
    },
    onResponderTerminationRequest: () => false,
  };

  const moveTabByAccessibility = (deltaFraction: number) => {
    const top = clampTabTop(tabTopRef.current + deltaFraction * height);
    tabTopRef.current = top;
    tabTop.setValue(top);
    onEdgeTabPositionChange(top / Math.max(height, 1));
  };

  const drawerResponderProps = {
    onTouchStart: (event: GestureResponderEvent) => {
      drawerTouchRef.current = beginTrack(event);
    },
    // Capture only a clear rightward horizontal drag: vertical
    // room scrolling, taps, and tile interactions keep their
    // touches; a deliberate swipe back closes the drawer.
    onMoveShouldSetResponderCapture: (event: GestureResponderEvent) => {
      const track = drawerTouchRef.current;
      if (!track || !open) return false;
      const dx = event.nativeEvent.pageX - track.x;
      return dx > 14 && isHorizontal(track, event);
    },
    onResponderGrant: () => {
      progress.stopAnimation();
    },
    onResponderMove: (event: GestureResponderEvent) => {
      if (drawerTouchRef.current) moveTrack(drawerTouchRef.current, event);
    },
    onResponderRelease: (event: GestureResponderEvent) => {
      const track = drawerTouchRef.current;
      drawerTouchRef.current = null;
      if (!track) return;
      const { raw } = moveTrack(track, event);
      const vx = velocityX(track);
      if (raw < 0.5 || vx > FLICK_VELOCITY) {
        pendingVelocityRef.current = (-vx * 1000) / Math.max(width, 1);
        onClose();
      } else {
        springTo(1, (-vx * 1000) / Math.max(width, 1));
      }
    },
    onResponderTerminate: () => {
      drawerTouchRef.current = null;
      if (open) springTo(1);
    },
    onResponderTerminationRequest: () => false,
  };

  const locked = vault.status !== 'unlocked';
  const drawerTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [width, 0],
    extrapolate: 'extend',
  });
  const tabTranslateX = progress.interpolate({
    inputRange: [-0.05, 0, 1],
    outputRange: [6, 0, -width],
    extrapolate: 'extend',
  });
  const tabOpacity = progress.interpolate({
    inputRange: [0.72, 0.94],
    outputRange: [1, 0],
    extrapolate: 'clamp',
  });

  const roomTab = (value: ClipRoom, label: string, count: number) => {
    const selected = room === value;
    return (
      <Pressable
        key={value}
        onPress={() => {
          vault.poke();
          onRoomChange(value);
        }}
        accessibilityRole="tab"
        accessibilityLabel={`${label}${locked ? ', locked' : ''}, ${count} ${count === 1 ? 'clip' : 'clips'}`}
        accessibilityState={{ selected }}
        style={[
          styles.roomTab,
          {
            backgroundColor: selected ? theme.primary : theme.backgroundElement,
            borderColor: selected ? theme.primary : theme.border,
          },
        ]}>
        <SymbolView
          name={
            value === 'sensitive'
              ? { ios: 'key.fill', android: 'vpn_key', web: 'vpn_key' }
              : { ios: 'eye.slash.fill', android: 'visibility_off', web: 'visibility_off' }
          }
          size={15}
          tintColor={selected ? theme.onPrimary : theme.primary}
        />
        <ThemedText
          type="smallBold"
          style={{ color: selected ? theme.onPrimary : theme.text }}>
          {label} · {count}
        </ThemedText>
        <SymbolView
          name={
            locked
              ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
              : { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
          }
          size={12}
          tintColor={selected ? theme.onPrimary : theme.textSecondary}
        />
      </Pressable>
    );
  };

  return (
    <>
      {mounted ? (
        <Animated.View
          accessibilityViewIsModal={open}
          style={[
            styles.drawer,
            {
              backgroundColor: theme.background,
              transform: [{ translateX: drawerTranslateX }],
            },
          ]}
          {...drawerResponderProps}>
          <SafeAreaView style={styles.drawerSafe} edges={['top', 'bottom', 'left', 'right']}>
            <View style={styles.header}>
              <View style={styles.headerText}>
                <ThemedText style={styles.title}>Protected</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {vault.status === 'unconfigured'
                    ? 'Set up your vault'
                    : locked
                      ? 'Locked'
                      : vault.secondsLeft <= VAULT_COUNTDOWN_VISIBLE_SECONDS
                        ? `Auto-locks in ${vault.secondsLeft}s`
                        : 'Unlocked'}
                </ThemedText>
              </View>
              {!locked ? (
                <Pressable
                  onPress={vault.lock}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Lock Protected rooms"
                  style={[styles.lockChip, { borderColor: theme.border }]}>
                  <SymbolView
                    name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                    size={12}
                    tintColor={theme.textSecondary}
                  />
                  <ThemedText type="small" themeColor="textSecondary">
                    Lock
                  </ThemedText>
                </Pressable>
              ) : null}
              <Pressable
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Close Protected"
                style={[
                  styles.closePill,
                  { backgroundColor: theme.surface, borderColor: theme.border },
                ]}>
                <SymbolView
                  name={{ ios: 'xmark', android: 'close', web: 'close' }}
                  size={13}
                  tintColor={theme.text}
                />
                <ThemedText type="smallBold">Close</ThemedText>
              </Pressable>
            </View>

            <View style={styles.roomTabs} accessibilityRole="tablist">
              {protectedRoomEnabled(vault.protectedRooms, 'sensitive')
                ? roomTab('sensitive', 'Sensitive', sensitiveCount)
                : null}
              {protectedRoomEnabled(vault.protectedRooms, 'private')
                ? roomTab('private', 'Private', privateCount)
                : null}
            </View>

            <View style={styles.content}>{children}</View>

            <View style={styles.footer} pointerEvents="none">
              <SymbolView
                name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                size={13}
                tintColor={theme.textSecondary}
              />
              <View style={styles.footerChevronOverlap}>
                <SymbolView
                  name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                  size={13}
                  tintColor={theme.textSecondary}
                />
              </View>
              <ThemedText type="small" themeColor="textSecondary">
                Swipe right or tap Close to return
              </ThemedText>
            </View>
          </SafeAreaView>
        </Animated.View>
      ) : null}

      {showEdgeTab ? (
        <Animated.View
          pointerEvents={open ? 'none' : 'auto'}
          style={[
            styles.edgeTabWrap,
            {
              opacity: tabOpacity,
              transform: [{ translateX: tabTranslateX }, { translateY: tabTop }],
            },
          ]}>
          <Animated.View style={{ transform: [{ translateX: hintX }] }}>
            <View {...tabResponderProps}>
              <Pressable
                onPress={() => {
                  if (Date.now() < suppressTabTapUntilRef.current) return;
                  onOpen();
                }}
                accessibilityRole="button"
                accessibilityLabel="Open Protected"
                accessibilityHint="Pull left or tap to open your Sensitive and Private rooms. Drag up or down to move this tab."
                accessibilityActions={[
                  { name: 'moveUp', label: 'Move tab up' },
                  { name: 'moveDown', label: 'Move tab down' },
                ]}
                onAccessibilityAction={(event) => {
                  if (event.nativeEvent.actionName === 'moveUp') {
                    moveTabByAccessibility(-0.08);
                  } else if (event.nativeEvent.actionName === 'moveDown') {
                    moveTabByAccessibility(0.08);
                  }
                }}
                accessibilityElementsHidden={open}
                importantForAccessibility={open ? 'no-hide-descendants' : 'auto'}
                style={({ pressed }) => [styles.edgeTab, pressed && styles.pressed]}>
                <SymbolView
                  name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }}
                  size={15}
                  tintColor="#E8C476"
                />
                <SymbolView
                  name={
                    locked
                      ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                      : { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }
                  }
                  size={16}
                  tintColor="#F3EDE2"
                />
              </Pressable>
            </View>
          </Animated.View>
        </Animated.View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  drawer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
    shadowColor: '#000000',
    shadowOffset: { width: -10, height: 0 },
    shadowOpacity: 0.28,
    shadowRadius: 20,
    elevation: 18,
  },
  drawerSafe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.two,
  },
  headerText: { flex: 1, gap: 1 },
  title: { fontSize: 19, fontWeight: '800' },
  lockChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  closePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  roomTabs: {
    flexDirection: 'row',
    gap: 9,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.two,
  },
  roomTab: {
    flex: 1,
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  content: { flex: 1, minHeight: 0 },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.one,
    // Clear of the integrated bar overlay, which sits above
    // the drawer in the app chrome.
    paddingBottom: 104,
  },
  footerChevronOverlap: { marginLeft: -7, marginRight: 4 },
  edgeTabWrap: {
    position: 'absolute',
    // Inset from the extreme edge: Android's back gesture
    // keeps the outermost strip; this tab owns the pull.
    // Vertical position is the translateY (draggable,
    // persisted as a fraction of window height).
    right: 12,
    top: 0,
    zIndex: 30,
  },
  edgeTab: {
    width: 34,
    height: TAB_HEIGHT,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: 'rgba(232,196,118,0.45)',
    backgroundColor: '#211D16',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    shadowColor: '#000000',
    shadowOffset: { width: -3, height: 4 },
    shadowOpacity: 0.28,
    shadowRadius: 10,
    elevation: 8,
  },
  pressed: { opacity: 0.78 },
});
