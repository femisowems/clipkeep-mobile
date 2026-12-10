import type { ComponentType } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';

import type { VideoClip } from './types';

/**
 * Video clips: where the bytes live, and the lazy
 * bridge to expo-video.
 *
 * expo-video is a native module, and OTA delivers this code to
 * binaries built before the module existed — so it is loaded
 * lazily (the expo-network pattern, see network.ts), and every
 * failure mode reads as "unavailable": intake stores the clip
 * without metadata, tiles fall back to a labelled frame, and
 * the detail view explains instead of crashing. Playback,
 * posters and durations light up with the follow-up EAS build
 * that carries the module.
 */

/** The intake size cap: 200 MB. Shared videos are copies in
 *  app storage, so the cap protects the phone from a multi-GB
 *  share silently doubling its footprint, while covering the
 *  realistic share range — social-app shares are tens of MB,
 *  and even a few minutes of phone screen recording at typical
 *  bitrates lands well under it. A refused share gets a note
 *  (capture.ts), never silence. */
export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

export function videosDir(): Directory {
  return new Directory(Paths.document, 'clipkeep-videos');
}

/** Where one stored video's bytes live on this device. The
 *  stored name is the clip id plus its extension, minted at
 *  intake — never the shared name, which can carry path
 *  separators and collides freely. */
export function localVideoFile(storedName: string): File {
  return new File(videosDir(), storedName);
}

export function localVideoUri(clip: VideoClip): string | null {
  try {
    const file = localVideoFile(clip.video.file);
    return file.exists ? file.uri : null;
  } catch {
    return null;
  }
}

/** Delete a stored video's bytes (its record is going away —
 *  delete, history trim, clear, sign-out wipe). Fail-soft: a
 *  leftover file is wasted space, never a crash. */
export function deleteLocalVideoFile(storedName: string): void {
  try {
    const file = localVideoFile(storedName);
    if (file.exists) file.delete();
  } catch {
    // Already gone or unreadable — nothing to clean up.
  }
}

// MARK: - The lazy expo-video bridge

/** A generated poster frame: expo-video's native image
 *  reference, which expo-image accepts directly as a source.
 *  Typed structurally — the concrete class is the module's. */
export interface VideoPoster {
  width: number;
  height: number;
}

export interface VideoPlayerLike {
  status: string;
  /** True while playing (expo-video). Optional in the
   *  structural type: older shapes may not carry it. */
  playing?: boolean;
  addListener?: (
    event: 'playingChange',
    listener: (payload: { isPlaying: boolean }) => void,
  ) => { remove: () => void };
  /** Seconds; 0 until the asset is ready. */
  duration: number;
  generateThumbnailsAsync: (
    times: number | number[],
    options?: { maxWidth?: number; maxHeight?: number },
  ) => Promise<VideoPoster[]>;
  release: () => void;
}

export interface VideoViewPropsLike {
  player: VideoPlayerLike;
  style?: StyleProp<ViewStyle>;
  nativeControls?: boolean;
  contentFit?: 'contain' | 'cover' | 'fill';
  fullscreenOptions?: { enable: boolean };
}

export interface VideoModuleLike {
  createVideoPlayer: (source: { uri: string }) => VideoPlayerLike;
  useVideoPlayer: (
    source: string,
    setup?: (player: VideoPlayerLike) => void,
  ) => VideoPlayerLike;
  VideoView: ComponentType<VideoViewPropsLike>;
}

let moduleCache: VideoModuleLike | null | undefined;

export function loadVideoModule(): VideoModuleLike | null {
  if (moduleCache !== undefined) return moduleCache;
  // Probe before requiring (launch crash, Dec 10, 2026): the
  // package entry calls requireNativeModule as it evaluates,
  // and a lazy require after bundle load is NOT protected by
  // try/catch — Metro reports the throw as fatal instead of
  // rethrowing it. Only require when the binary has it.
  if (!requireOptionalNativeModule('ExpoVideo')) {
    moduleCache = null;
    return moduleCache;
  }
  try {
    // Lazy on purpose (see the header): a static import would
    // break older binaries the moment this file ships by OTA.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    moduleCache = require('expo-video') as VideoModuleLike;
  } catch {
    moduleCache = null;
  }
  return moduleCache;
}

/** True when this binary carries the video module — the
 *  detail view uses it to choose between the player and the
 *  "needs the next build" note. */
export function videoModuleAvailable(): boolean {
  return loadVideoModule() !== null;
}

async function waitForReady(player: VideoPlayerLike, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (player.status === 'readyToPlay') return true;
    if (player.status === 'error') return false;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return player.status === 'readyToPlay';
}

function releaseQuietly(player: VideoPlayerLike | null): void {
  try {
    player?.release();
  } catch {
    // Already released or never fully created.
  }
}

/** Read a stored video's duration (intake metadata). Null
 *  when the module is unavailable or the file won't load —
 *  the tile/detail players still learn it live. */
export async function readVideoDurationMs(uri: string): Promise<number | null> {
  const mod = loadVideoModule();
  if (!mod) return null;
  let player: VideoPlayerLike | null = null;
  try {
    player = mod.createVideoPlayer({ uri });
    if (!(await waitForReady(player))) return null;
    return player.duration > 0 ? Math.round(player.duration * 1000) : null;
  } catch {
    return null;
  } finally {
    releaseQuietly(player);
  }
}

export interface VideoPosterResult {
  poster: VideoPoster | null;
  durationMs?: number;
}

// Posters are generated one or two at a time: each generation
// spins up a real native player, so a grid full of videos
// must not create a dozen at once. Results (and in-flight
// jobs) are cached per stored file for the session — a poster
// is a native image reference and can't be persisted, so this
// cache is the tile's only source.
const posterCache = new Map<string, VideoPosterResult>();
const posterInFlight = new Map<string, Promise<VideoPosterResult>>();
let posterSlots = 2;
const posterWaiters: (() => void)[] = [];

function acquirePosterSlot(): Promise<void> {
  if (posterSlots > 0) {
    posterSlots -= 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => posterWaiters.push(resolve));
}

function releasePosterSlot(): void {
  const next = posterWaiters.shift();
  if (next) next();
  else posterSlots += 1;
}

export function cachedVideoPoster(storedName: string): VideoPosterResult | null {
  return posterCache.get(storedName) ?? null;
}

/** Generate (or reuse) the poster frame for a stored video:
 *  a frame ~10% in (frame 0 is often a fade from black),
 *  capped at 480px. Fail-soft throughout — null poster means
 *  the tile renders its labelled fallback frame. */
export function requestVideoPoster(clip: VideoClip): Promise<VideoPosterResult> {
  const hit = posterCache.get(clip.video.file);
  if (hit) return Promise.resolve(hit);
  const existing = posterInFlight.get(clip.video.file);
  if (existing) return existing;
  const job = (async (): Promise<VideoPosterResult> => {
    const uri = localVideoUri(clip);
    const mod = loadVideoModule();
    if (!uri || !mod) return { poster: null };
    await acquirePosterSlot();
    let player: VideoPlayerLike | null = null;
    let result: VideoPosterResult = { poster: null };
    try {
      player = mod.createVideoPlayer({ uri });
      if (await waitForReady(player)) {
        const durationMs =
          player.duration > 0 ? Math.round(player.duration * 1000) : undefined;
        const atSeconds = player.duration > 0 ? Math.min(player.duration * 0.1, 2) : 0;
        const posters = await player.generateThumbnailsAsync(atSeconds, {
          maxWidth: 480,
          maxHeight: 480,
        });
        result = { poster: posters[0] ?? null, durationMs };
      }
    } catch {
      result = { poster: null };
    } finally {
      // Cache failures too: a video whose poster won't
      // generate keeps its fallback frame instead of spinning
      // up a fresh player on every Gallery reload.
      posterCache.set(clip.video.file, result);
      releaseQuietly(player);
      releasePosterSlot();
      posterInFlight.delete(clip.video.file);
    }
    return result;
  })();
  posterInFlight.set(clip.video.file, job);
  return job;
}
