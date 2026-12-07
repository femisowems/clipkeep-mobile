import * as Clipboard from 'expo-clipboard';
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync, randomUUID } from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

import { deviceId, insertLocalClip, latestClip } from './db';
import { isHexColor } from './format';
import type { ClipRecord, StoredClip } from './types';

/**
 * Deliberate capture (Design C): the clipboard is read only when
 * the user taps Save — Android and iOS give apps no background
 * clipboard access, so every phone clip starts with a tap. Text is
 * classified the way the Mac's funnel does: a whole-string colour
 * literal becomes a colour clip, a lone URL becomes a link,
 * anything else is text. Images are stored content-addressed
 * (SHA-256 of the bytes) so the push pass can presign-upload them.
 */

export type CaptureResult =
  | { status: 'saved'; clip: StoredClip }
  | { status: 'duplicate' }
  | { status: 'empty' }
  | { status: 'failed'; message: string };

function nowSeconds(): number {
  return Date.now() / 1000;
}

async function baseRecord(kind: ClipRecord['kind']): Promise<ClipRecord> {
  const now = nowSeconds();
  return {
    schema: 1,
    id: randomUUID(),
    kind,
    createdAt: now,
    updatedAt: now,
    pinned: false,
    board: null,
    origin: { deviceId: await deviceId(), platform: Platform.OS },
    deleted: false,
  };
}

/** Classify raw text into a record (null when there's nothing to
 *  save). Exported for the share-intent path, which arrives as
 *  text too. */
export async function recordFromText(raw: string): Promise<ClipRecord | null> {
  const text = raw.trim();
  if (!text) return null;
  if (isHexColor(text)) {
    return { ...(await baseRecord('color')), text };
  }
  if (/^https?:\/\/\S+$/i.test(text)) {
    return { ...(await baseRecord('link')), text };
  }
  return { ...(await baseRecord('text')), text };
}

/** Pure base64 decode (no platform atob dependency). */
export function base64ToBytes(base64: string): Uint8Array {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Map([...chars].map((c, i) => [c, i]));
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup.get(clean[i]) ?? 0;
    const b = lookup.get(clean[i + 1]) ?? 0;
    const c = clean[i + 2] === '=' ? 0 : (lookup.get(clean[i + 2]) ?? 0);
    const d = clean[i + 3] === '=' ? 0 : (lookup.get(clean[i + 3]) ?? 0);
    bytes.push((a << 2) | (b >> 4));
    if (clean[i + 2] !== '=') bytes.push(((b & 15) << 4) | (c >> 2));
    if (clean[i + 3] !== '=') bytes.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(bytes);
}

function imagesDir(): Directory {
  return new Directory(Paths.document, 'clipkeep-images');
}

/** Where a captured image's bytes live on this device. The
 *  digest is base64 (the sync record's convention) and can
 *  contain '/' — a path separator — so the on-disk name swaps
 *  it for '_'. ('+' and '=' are legal filename characters and
 *  stay.) Every read and write goes through here, so the
 *  mapping is consistent; a digest containing '/' could never
 *  be written before this fix (File.create failed with
 *  ENOENT), so no saved file is orphaned by the rename. */
export function localImageFile(sha256: string, ext: string): File {
  return new File(imagesDir(), `${sha256.replace(/\//g, '_')}.${ext}`);
}

async function recordFromClipboardImage(): Promise<ClipRecord | null> {
  // Some Android clipboard providers can't transcode the copied
  // image to PNG (Samsung's screenshot tooling is one); JPEG is
  // the fallback format, stored under its own extension so the
  // presign pass derives the right content type.
  const attempts: { format: 'png' | 'jpeg'; ext: string }[] = [
    { format: 'png', ext: 'png' },
    { format: 'jpeg', ext: 'jpg' },
  ];
  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      const image = await Clipboard.getImageAsync({ format: attempt.format });
      if (!image || !image.data) continue;
      const sha256 = await digestStringAsync(CryptoDigestAlgorithm.SHA256, image.data, {
        encoding: CryptoEncoding.BASE64,
      });
      const file = localImageFile(sha256, attempt.ext);
      if (!file.exists) {
        imagesDir().create({ idempotent: true, intermediates: true });
        file.create({ overwrite: true });
        file.write(base64ToBytes(image.data));
      }
      return {
        ...(await baseRecord('image')),
        image: {
          file: `phone-${sha256.slice(0, 8)}.${attempt.ext}`,
          sha256,
          width: image.size?.width,
          height: image.size?.height,
        },
      };
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
  return null;
}

function sameContent(a: ClipRecord, b: ClipRecord): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'image') return a.image?.sha256 === b.image?.sha256;
  return a.text === b.text;
}

/** Save a record unless it's identical to the newest clip. */
export async function saveRecord(record: ClipRecord): Promise<CaptureResult> {
  const latest = await latestClip();
  if (latest && sameContent(latest, record)) return { status: 'duplicate' };
  const stored: StoredClip = { ...record, rev: 0, serverUpdatedAt: 0 };
  await insertLocalClip(stored);
  return { status: 'saved', clip: stored };
}

/** The Save-clipboard tap: string content first, image second
 *  (a copied image usually carries no string). */
export async function captureClipboard(): Promise<CaptureResult> {
  try {
    if (await Clipboard.hasStringAsync()) {
      const text = await Clipboard.getStringAsync();
      const record = await recordFromText(text);
      if (record) return await saveRecord(record);
    }
    if (await Clipboard.hasImageAsync()) {
      const record = await recordFromClipboardImage();
      if (record) return await saveRecord(record);
    }
    return { status: 'empty' };
  } catch (e) {
    // Dev-stage diagnostics: carry the native reason in the note so
    // a screenshot of the failure says what actually went wrong.
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't read the clipboard. ${detail.slice(0, 120)}` };
  }
}

/** A share-sheet arrival (text or a URL) takes the same path. */
export async function captureSharedText(raw: string): Promise<CaptureResult> {
  try {
    const record = await recordFromText(raw);
    if (!record) return { status: 'empty' };
    return await saveRecord(record);
  } catch {
    return { status: 'failed', message: "Couldn't save what was shared. Try again." };
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    out += chars[a >> 2];
    out += chars[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? chars[c & 63] : '=';
  }
  return out;
}

// The extensions the push pass can presign (its content-type map) —
// a shared image outside this set can't be uploaded, so it is
// refused here rather than stored as a clip that never syncs.
const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'image/tiff': 'tiff',
};

export interface SharedImageFile {
  path: string;
  mimeType?: string | null;
  fileName?: string | null;
  width?: number | null;
  height?: number | null;
}

/** A share-sheet image file: read the bytes, store them
 *  content-addressed exactly like a clipboard image (same digest
 *  convention, so the same picture dedupes across both paths),
 *  and save the record through the normal capture funnel. */
export async function captureSharedImage(shared: SharedImageFile): Promise<CaptureResult> {
  try {
    const ext = IMAGE_EXT_BY_MIME[(shared.mimeType ?? '').toLowerCase()];
    if (!ext) {
      return { status: 'failed', message: "That shared file isn't an image ClipKeep can store." };
    }
    const bytes = await new File(shared.path).bytes();
    if (bytes.length === 0) return { status: 'empty' };
    const sha256 = await digestStringAsync(CryptoDigestAlgorithm.SHA256, bytesToBase64(bytes), {
      encoding: CryptoEncoding.BASE64,
    });
    const file = localImageFile(sha256, ext);
    if (!file.exists) {
      imagesDir().create({ idempotent: true, intermediates: true });
      file.create({ overwrite: true });
      file.write(bytes);
    }
    const record: ClipRecord = {
      ...(await baseRecord('image')),
      image: {
        file: `phone-${sha256.slice(0, 8)}.${ext}`,
        sha256,
        width: shared.width ?? undefined,
        height: shared.height ?? undefined,
      },
    };
    return await saveRecord(record);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't save the shared image. ${detail.slice(0, 120)}` };
  }
}
