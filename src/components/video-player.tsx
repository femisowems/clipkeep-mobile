import { useEffect, useRef } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  loadVideoModule,
  type VideoModuleLike,
  type VideoPlayerLike,
} from '@/lib/video';

/**
 * The full-media video player (Femi's requirement: tap a media
 * clip, view the full media). A native player with its own
 * controls — play/pause, seek, and the fullscreen button the
 * `fullscreenOptions` prop enables, which is the full view.
 *
 * expo-video is loaded lazily through lib/video: on a binary
 * built before the module existed, this renders an explanation
 * instead of crashing, and the real player lights up with the
 * follow-up build. The hook lives in the child component,
 * which only mounts when the module is present, so the hook
 * order is never conditional.
 */
function NativeVideoPlayer({
  mod,
  uri,
  style,
  onPlayingChange,
}: {
  mod: VideoModuleLike;
  uri: string;
  style?: StyleProp<ViewStyle>;
  onPlayingChange?: (playing: boolean) => void;
}) {
  const player: VideoPlayerLike = mod.useVideoPlayer(uri);
  const playingChangeRef = useRef(onPlayingChange);
  useEffect(() => {
    playingChangeRef.current = onPlayingChange;
  }, [onPlayingChange]);
  // Report playback so Protected rooms can hold auto-lock
  // off while a Private video plays — never relock
  // mid-playback. Reports false on unmount/pause/end.
  useEffect(() => {
    const report = (playing: boolean) => playingChangeRef.current?.(playing);
    report(player.playing === true);
    const subscription =
      typeof player.addListener === 'function'
        ? player.addListener('playingChange', (payload) => report(payload.isPlaying))
        : null;
    return () => {
      subscription?.remove();
      report(false);
    };
  }, [player]);
  return (
    <mod.VideoView
      player={player}
      style={style}
      nativeControls
      contentFit="contain"
      fullscreenOptions={{ enable: true }}
    />
  );
}

export function VideoPlayerView({
  uri,
  style,
  onPlayingChange,
}: {
  uri: string | null;
  style?: StyleProp<ViewStyle>;
  onPlayingChange?: (playing: boolean) => void;
}) {
  const theme = useTheme();
  const mod = loadVideoModule();
  if (!uri) {
    return (
      <View style={[styles.placeholder, { backgroundColor: theme.backgroundElement }, style]}>
        <ThemedText type="small" themeColor="textSecondary">
          The video file is missing on this phone.
        </ThemedText>
      </View>
    );
  }
  if (!mod) {
    return (
      <View style={[styles.placeholder, { backgroundColor: theme.backgroundElement }, style]}>
        <ThemedText type="small" themeColor="textSecondary" style={styles.placeholderText}>
          Video playback arrives with the next ClipKeep app build — this clip is saved on your
          phone, ready to play as soon as that build lands.
        </ThemedText>
      </View>
    );
  }
  return <NativeVideoPlayer mod={mod} uri={uri} style={style} onPlayingChange={onPlayingChange} />;
}

const styles = StyleSheet.create({
  placeholder: {
    borderRadius: 12,
    padding: Spacing.four,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 180,
  },
  placeholderText: { textAlign: 'center', lineHeight: 19 },
});
