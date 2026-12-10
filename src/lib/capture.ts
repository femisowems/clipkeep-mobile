import * as Clipboard from 'expo-clipboard';
import { CryptoDigestAlgorithm, digest, randomUUID } from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

import {
  deviceId,
  enforceHistoryLimit,
  getExcludeCredentials,
  getHistoryLimit,
  getProtectedRooms,
  protectedRoomEnabled,
  getSkipDuplicates,
  insertLocalClip,
  latestClip,
  listBoards,
  listExtraBoards,
  listPendingPush,
  rewriteClipPayload,
  type ClipRoom,
} from './db';
import {
  MAX_DOCUMENT_BYTES,
  deleteLocalDocumentFile,
  documentsDir,
  localDocumentFile,
  resolveDocumentType,
} from './document';
import { formatBytes, isHexColor } from './format';
import { detectSecret } from './secrets';
import { smartBoardAssignment } from './smartboard';
import {
  isDocumentClip,
  isLocalOnlyClip,
  isVideoClip,
  type ClipRecord,
  type DocumentClip,
  type LocalClip,
  type StoredClip,
  type VideoClip,
} from './types';
import {
  MAX_VIDEO_BYTES,
  deleteLocalVideoFile,
  localVideoFile,
  readVideoDurationMs,
  videosDir,
} from './video';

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
  | { status: 'saved'; clip: LocalClip; secret?: boolean; room?: ClipRoom | null }
  | { status: 'duplicate' }
  | { status: 'empty' }
  | { status: 'excluded'; message: string }
  | { status: 'failed'; message: string };

/** A capture the user explicitly marked private ("Save
 *  privately" on the capture bar): the clip is born into a
 *  Private room — every kind, text included. This is
 *  explicit user intent (the swipe-arm), so it wins over
 *  secret detection and over "Exclude passwords": he asked
 *  for the Vault, and the Vault is sealed the same way.
 *  (Session 14, step 19: an armed save landed in Sensitive
 *  because detection outranked the arm.) */
export interface CaptureOptions {
  protect?: boolean;
  /** Manual adds from the armed bottom sheet (Manual Add
   *  Variation B, Dec 10, 2026): every kind lands in the
   *  Private room, text included — the sheet's banner
   *  promises the Vault. Explicit intent wins over secret
   *  detection and "Exclude passwords" alike. */
  privateRoom?: boolean;
}

type RoomRouting = ClipRoom | null | 'refuse-secret' | 'refuse-private';

function roomForCapture(
  record: ClipRecord,
  options: CaptureOptions | undefined,
  isSecret: boolean,
  rooms: Awaited<ReturnType<typeof getProtectedRooms>>,
): RoomRouting {
  const sensitiveOn = protectedRoomEnabled(rooms, 'sensitive');
  const privateOn = protectedRoomEnabled(rooms, 'private');
  // Explicit arm first: swipe-armed Private is the user's
  // stated intent and outranks auto-detection — a detected
  // secret saved while armed lands in Private (no 24h
  // expiry), not Sensitive. Only when Private itself is
  // disabled does text fall back to Sensitive; media is
  // refused rather than rerouted somewhere it cannot live.
  if (options?.protect || options?.privateRoom) {
    if (privateOn) return 'private';
    const textKind =
      record.kind === 'text' || record.kind === 'link' || record.kind === 'color';
    return textKind && sensitiveOn ? 'sensitive' : 'refuse-private';
  }
  // Detected secret: Sensitive is its home. With Sensitive
  // off it routes to Private if enabled (sealed the same,
  // without the 24h expiry); with both rooms off it is
  // refused outright — never silently dropped into the
  // open grid, never silently lost.
  if (isSecret) {
    if (sensitiveOn) return 'sensitive';
    return privateOn ? 'private' : 'refuse-secret';
  }
  return null;
}

/** The board names Smart Boards may file under: boards clips
 *  already carry (the only ones other devices can have) plus
 *  the empty boards created on this phone. */
async function knownBoardNames(): Promise<string[]> {
  const [boards, extras] = await Promise.all([listBoards(), listExtraBoards()]);
  return [...boards.map((b) => b.name), ...extras];
}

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

/** Where a captured image's bytes live on this device. New
 *  digests are hex, safe as a filename as-is; the '/' → '_'
 *  swap covers files written before the digest fix, whose
 *  base64 digests could contain '/' — a path separator — and
 *  the migration below reads those files through here. */
export function localImageFile(sha256: string, ext: string): File {
  return new File(imagesDir(), `${sha256.replace(/\//g, '_')}.${ext}`);
}

/** SHA-256 of the raw bytes as 64 lowercase hex characters —
 *  the digest convention the backend presign validates and
 *  the Mac computes (sha256Hex), so the same image on two
 *  devices is the same content address and one cloud object.
 *  (The phone originally stored a base64 digest of the base64
 *  text; the backend rejects that format, so no phone image
 *  bytes ever uploaded — see migrateLegacyImageDigests.) */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const hash = await digest(CryptoDigestAlgorithm.SHA256, buffer);
  const view = new Uint8Array(hash);
  let hex = '';
  for (const b of view) hex += b.toString(16).padStart(2, '0');
  return hex;
}

const HEX_SHA256 = /^[a-f0-9]{64}$/;

/** One-time repair for image clips captured before the digest
 *  fix: their sha256 is a base64 digest the backend presign
 *  rejects, so their bytes (and, through the push gate, their
 *  records) could never sync. Recompute the hex digest from
 *  the local bytes, move the file to the hex name, and rewrite
 *  the record — it stays dirty, so the same push pass uploads
 *  it. Clips whose bytes are gone are left alone. Runs at the
 *  head of every push pass; a no-op once everything is hex. */
export async function migrateLegacyImageDigests(): Promise<void> {
  const pending = await listPendingPush();
  for (const clip of pending) {
    if (clip.kind !== 'image' || !clip.image || HEX_SHA256.test(clip.image.sha256)) continue;
    const ext = clip.image.file.split('.').pop()?.toLowerCase() ?? '';
    if (!ext) continue;
    const oldFile = localImageFile(clip.image.sha256, ext);
    if (!oldFile.exists) continue;
    const bytes = await oldFile.bytes();
    const sha256 = await sha256Hex(bytes);
    const newFile = localImageFile(sha256, ext);
    if (!newFile.exists) {
      imagesDir().create({ idempotent: true, intermediates: true });
      newFile.create({ overwrite: true });
      newFile.write(bytes);
    }
    await rewriteClipPayload({
      ...clip,
      updatedAt: nowSeconds(),
      image: { ...clip.image, sha256, file: `phone-${sha256.slice(0, 8)}.${ext}` },
    });
    try {
      oldFile.delete();
    } catch {
      // A leftover file under the old name is harmless.
    }
  }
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
      const bytes = base64ToBytes(image.data);
      const sha256 = await sha256Hex(bytes);
      const file = localImageFile(sha256, attempt.ext);
      if (!file.exists) {
        imagesDir().create({ idempotent: true, intermediates: true });
        file.create({ overwrite: true });
        file.write(bytes);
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

/** Save a record through the Settings gates, in order:
 *  duplicate-skipping (unless the user turned it off), then
 *  the Privacy card — a detected credential is refused
 *  outright when "Exclude passwords" is on — then the room
 *  assignment: a detected secret is born into the Sensitive
 *  room (the Protected-rooms model, Dec 10 2026 — it leaves
 *  the open grid entirely; the pre-rooms "stay on this phone"
 *  toggle is retired, because protected clips now sync
 *  encrypted), and a capture marked private is born into its
 *  kind's room. Then the history limit trims the oldest
 *  unpinned clips. Detection only sees text; an image's bytes
 *  carry nothing to scan. */
export async function saveRecord(
  record: ClipRecord,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  if (await getSkipDuplicates()) {
    const latest = await latestClip();
    if (latest && !isLocalOnlyClip(latest) && sameContent(latest, record)) {
      return { status: 'duplicate' };
    }
  }
  let secret = false;
  if (record.text) {
    const match = detectSecret(record.text);
    if (match) {
      // Exclude passwords refuses auto-captured credentials;
      // an explicitly armed Private save is deliberate, so
      // it is exempt — the clip goes to the Vault instead.
      const explicitlyPrivate = options?.protect || options?.privateRoom;
      if (
        match.kind === 'credential' &&
        !explicitlyPrivate &&
        (await getExcludeCredentials())
      ) {
        return {
          status: 'excluded',
          message: 'That looks like a password or key — not saved. (Settings → Privacy)',
        };
      }
      secret = true;
    }
  }
  const routing = roomForCapture(record, options, secret, await getProtectedRooms());
  if (routing === 'refuse-secret') {
    return {
      status: 'excluded',
      message:
        'That looks like a secret, and Protected rooms are off — not saved. (Settings → Privacy → Protected rooms)',
    };
  }
  if (routing === 'refuse-private') {
    return {
      status: 'excluded',
      message:
        'Private is off in Settings → Privacy → Protected rooms — not saved privately.',
    };
  }
  const room = routing;
  // A snippet that lands in a Protected room stops being a
  // snippet: the sealed wire form strips isSnippet
  // (protected-sync), so keeping the flag locally would
  // promise fill-in behaviour the synced record cannot
  // carry. It saves as a plain protected clip instead.
  if (room !== null && record.isSnippet) delete record.isSnippet;
  // Smart Boards (Dec 10, 2026): a clip born in the open
  // grid with no board takes the existing board its source
  // names — the assignment is the record's board field, so
  // it syncs like any manual filing. Room-born clips are
  // exempt (a detected secret, or a capture marked
  // private): they leave the open grid entirely, and filing
  // one into a board would surface it there.
  if (room === null && record.board === null) {
    const assigned = smartBoardAssignment(null, {
      sourceApp: record.sourceApp,
      sourceId: record.sourceId,
      text: record.text,
    }, await knownBoardNames());
    if (assigned) record.board = assigned;
  }
  const stored: StoredClip = { ...record, rev: 0, serverUpdatedAt: 0 };
  await insertLocalClip(stored, { room });
  try {
    await enforceHistoryLimit(await getHistoryLimit());
  } catch {
    // Retention is housekeeping; it never fails a save.
  }
  return { status: 'saved', clip: stored, secret, room };
}

/** The Save-clipboard tap: string content first, image second
 *  (a copied image usually carries no string). */
export async function captureClipboard(options?: CaptureOptions): Promise<CaptureResult> {
  try {
    if (await Clipboard.hasStringAsync()) {
      const text = await Clipboard.getStringAsync();
      const record = await recordFromText(text);
      if (record) return await saveRecord(record, options);
    }
    if (await Clipboard.hasImageAsync()) {
      const record = await recordFromClipboardImage();
      if (record) return await saveRecord(record, options);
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
export async function captureSharedText(
  raw: string,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  try {
    const record = await recordFromText(raw);
    if (!record) return { status: 'empty' };
    return await saveRecord(record, options);
  } catch {
    return { status: 'failed', message: "Couldn't save what was shared. Try again." };
  }
}

/**
 * Manual adds (Manual Add Variation B, Dec 10, 2026): the
 * bottom sheet's composers save through the same funnel as
 * every other capture — secret detection, Smart Boards,
 * duplicate-skipping, history limit — with the kind the
 * user picked, not the kind classification would guess. A
 * Text add stays text even when it looks like a URL; a
 * Snippet add classifies like shared text (a lone URL is a
 * link snippet) and carries the snippet flag unless the
 * save lands in a Protected room (see saveRecord).
 */

export async function captureManualText(
  raw: string,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  const text = raw.trim();
  if (!text) return { status: 'empty' };
  return saveRecord({ ...(await baseRecord('text')), text }, options);
}

export async function captureManualSnippet(
  raw: string,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  const record = await recordFromText(raw);
  if (!record) return { status: 'empty' };
  record.isSnippet = true;
  return saveRecord(record, options);
}

/** A typed link, normalized: a bare domain gains https://,
 *  anything that is not an http(s) URL with a real host is
 *  refused (null) so the composer can say so inline. */
export function normalizeManualLink(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname.includes('.') && url.hostname !== 'localhost') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function captureManualLink(
  raw: string,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  const text = normalizeManualLink(raw);
  if (!text) {
    return { status: 'failed', message: "That doesn't look like a web link." };
  }
  return saveRecord({ ...(await baseRecord('link')), text }, options);
}

/** A typed colour, canonicalized to the colour clip's
 *  stored form: #RGB expands to #RRGGBB, #RRGGBB and
 *  #RRGGBBAA pass through uppercased, the leading # is
 *  optional. Anything else is refused (null). */
export function normalizeHexColor(raw: string): string | null {
  const match = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(raw.trim());
  if (!match) return null;
  const hex = match[1].toUpperCase();
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

export async function captureManualColor(
  raw: string,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  const text = normalizeHexColor(raw);
  if (!text || !isHexColor(text)) {
    return { status: 'failed', message: "That isn't a hex colour ClipKeep can store." };
  }
  return saveRecord({ ...(await baseRecord('color')), text }, options);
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

function imageExtFromName(fileName?: string | null): string | null {
  const fromName = fileName?.split('.').pop()?.toLowerCase();
  if (!fromName) return null;
  const ext = fromName === 'jpeg' ? 'jpg' : fromName === 'heif' ? 'heic' : fromName;
  return Object.values(IMAGE_EXT_BY_MIME).includes(ext) ? ext : null;
}

/** A share-sheet image file: read the bytes, store them
 *  content-addressed exactly like a clipboard image (same digest
 *  convention, so the same picture dedupes across both paths),
 *  and save the record through the normal capture funnel. */
export async function captureSharedImage(
  shared: SharedImageFile,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  try {
    const ext =
      IMAGE_EXT_BY_MIME[(shared.mimeType ?? '').toLowerCase()] ??
      imageExtFromName(shared.fileName);
    if (!ext) {
      return { status: 'failed', message: "That shared file isn't an image ClipKeep can store." };
    }
    const bytes = await new File(shared.path).bytes();
    if (bytes.length === 0) return { status: 'empty' };
    const sha256 = await sha256Hex(bytes);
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
    return await saveRecord(record, options);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't save the shared image. ${detail.slice(0, 120)}` };
  }
}

// The video containers the intake stores. A shared video in a
// container outside this set is refused with a note rather
// than stored under a guessed extension the player can't open.
const VIDEO_EXT_BY_MIME: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
};

export interface SharedVideoFile {
  path: string;
  mimeType?: string | null;
  fileName?: string | null;
}

function videoExtFor(shared: SharedVideoFile): string | null {
  const byMime = VIDEO_EXT_BY_MIME[(shared.mimeType ?? '').toLowerCase()];
  if (byMime) return byMime;
  const fromName = shared.fileName?.split('.').pop()?.toLowerCase();
  if (fromName && Object.values(VIDEO_EXT_BY_MIME).includes(fromName)) return fromName;
  return null;
}

/** A share-sheet video (video clips v1): the bytes are copied
 *  into the app's videos directory under the clip's own id —
 *  the shared cache file is the plugin's to clean up, and the
 *  shared name is display text, not a path. The record is a
 *  VideoClip: phone-only in the open library (the plaintext
 *  push query excludes its kind outright), sealed-syncing
 *  from the Private room. The gates
 *  mirror the other capture paths — the size cap first (with
 *  a note, never silence), skip-duplicates against the newest
 *  clip, the history limit after the save. Secret detection
 *  does not apply: it reads text, and a video carries none
 *  the funnel can scan. */
export async function captureSharedVideo(
  shared: SharedVideoFile,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  let storedName: string | null = null;
  try {
    const ext = videoExtFor(shared);
    if (!ext) {
      return { status: 'failed', message: "That shared file isn't a video ClipKeep can store." };
    }
    const source = new File(shared.path);
    if (!source.exists) {
      return {
        status: 'failed',
        message: "Couldn't read that shared video — it may have been moved.",
      };
    }
    const size = source.size ?? 0;
    if (size === 0) return { status: 'empty' };
    if (size > MAX_VIDEO_BYTES) {
      return {
        status: 'failed',
        message: `That video is ${formatBytes(size)} — ClipKeep saves videos up to ${formatBytes(MAX_VIDEO_BYTES)}, so it wasn't saved.`,
      };
    }
    const name = shared.fileName?.trim() || `Video.${ext}`;
    if (await getSkipDuplicates()) {
      const latest = await latestClip();
      if (latest && isVideoClip(latest) && latest.video.size === size && latest.video.name === name) {
        return { status: 'duplicate' };
      }
    }
    const id = randomUUID();
    storedName = `${id}.${ext}`;
    const dest = localVideoFile(storedName);
    videosDir().create({ idempotent: true, intermediates: true });
    try {
      source.copy(dest);
    } catch {
      // Some providers hand over a file the copy path can't
      // relocate; stream the bytes through instead.
      dest.create({ overwrite: true });
      dest.write(await source.bytes());
    }
    const durationMs = await readVideoDurationMs(dest.uri);
    const now = nowSeconds();
    const clip: VideoClip = {
      schema: 1,
      id,
      kind: 'video',
      video: {
        file: storedName,
        name,
        size,
        durationMs: durationMs ?? undefined,
        // The validated container type, carried into the
        // sealed content when this clip syncs from Private.
        mimeType:
          shared.mimeType && VIDEO_EXT_BY_MIME[shared.mimeType.toLowerCase()]
            ? shared.mimeType.toLowerCase()
            : undefined,
      },
      createdAt: now,
      updatedAt: now,
      pinned: false,
      board: null,
      origin: { deviceId: await deviceId(), platform: Platform.OS },
      deleted: false,
      rev: 0,
      serverUpdatedAt: 0,
    };
    // A video marked private is born into the Private room:
    // the room column moves it out of the open grid into the
    // Vault, and the encrypted push path syncs its bytes
    // sealed (open-grid videos stay phone-only).
    const wantsPrivate = options?.protect || options?.privateRoom;
    if (wantsPrivate && !protectedRoomEnabled(await getProtectedRooms(), 'private')) {
      return {
        status: 'excluded',
        message:
          'Private is off in Settings → Privacy → Protected rooms — not saved privately.',
      };
    }
    const room: ClipRoom | null = wantsPrivate ? 'private' : null;
    // Smart Boards: an open-grid video takes the board its
    // source names, same as any clip (a video record carries
    // no source identity and its name is display text, so in
    // practice the matcher rarely fires here — the rule is
    // uniform anyway). The board is local, like the clip.
    if (room === null) {
      clip.board = await smartBoardAssignment(null, { text: name }, await knownBoardNames());
    }
    await insertLocalClip(clip, { room });
    try {
      await enforceHistoryLimit(await getHistoryLimit());
    } catch {
      // Retention is housekeeping; it never fails a save.
    }
    return { status: 'saved', clip, room };
  } catch (e) {
    // A failed save must not leave its copied bytes behind.
    if (storedName) deleteLocalVideoFile(storedName);
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't save the shared video. ${detail.slice(0, 120)}` };
  }
}

export interface SharedDocumentFile {
  path: string;
  mimeType?: string | null;
  fileName?: string | null;
}

/** A share-sheet document (curated document shares,
 *  Dec 10, 2026): the bytes are copied into the app's
 *  documents directory under the clip's own id — the
 *  shared cache file is the plugin's to clean up, and the
 *  shared name is display text, not a path. Exactly like
 *  video: phone-only in the open library, sealed-syncing
 *  from the Private room. Intake validates against
 *  the curated type table again (registration gates the
 *  share sheet; this gates the store), then the size cap,
 *  skip-duplicates against the newest clip, and the
 *  history limit after the save — every refusal a note,
 *  never silence. Secret detection does not apply: it
 *  reads text, and a document's bytes are never scanned. */
export async function captureSharedDocument(
  shared: SharedDocumentFile,
  options?: CaptureOptions,
): Promise<CaptureResult> {
  let storedName: string | null = null;
  try {
    const resolved = resolveDocumentType(shared.mimeType, shared.fileName);
    if (!resolved) {
      return {
        status: 'failed',
        message: "That shared file isn't a document ClipKeep can store.",
      };
    }
    const source = new File(shared.path);
    if (!source.exists) {
      return {
        status: 'failed',
        message: "Couldn't read that shared document — it may have been moved.",
      };
    }
    const size = source.size ?? 0;
    if (size === 0) return { status: 'empty' };
    if (size > MAX_DOCUMENT_BYTES) {
      return {
        status: 'failed',
        message: `That document is ${formatBytes(size)} — ClipKeep saves documents up to ${formatBytes(MAX_DOCUMENT_BYTES)}, so it wasn't saved.`,
      };
    }
    const name = shared.fileName?.trim() || `Document.${resolved.ext}`;
    if (await getSkipDuplicates()) {
      const latest = await latestClip();
      if (
        latest &&
        isDocumentClip(latest) &&
        latest.document.size === size &&
        latest.document.name === name
      ) {
        return { status: 'duplicate' };
      }
    }
    const id = randomUUID();
    storedName = `${id}.${resolved.ext}`;
    const dest = localDocumentFile(storedName);
    documentsDir().create({ idempotent: true, intermediates: true });
    try {
      source.copy(dest);
    } catch {
      // Some providers hand over a file the copy path can't
      // relocate; stream the bytes through instead.
      dest.create({ overwrite: true });
      dest.write(await source.bytes());
    }
    const now = nowSeconds();
    const clip: DocumentClip = {
      schema: 1,
      id,
      kind: 'document',
      document: { file: storedName, name, size, mimeType: resolved.mimeType },
      createdAt: now,
      updatedAt: now,
      pinned: false,
      board: null,
      origin: { deviceId: await deviceId(), platform: Platform.OS },
      deleted: false,
      rev: 0,
      serverUpdatedAt: 0,
    };
    // A document marked private is born into the Private
    // room, like a video: the room column moves it out of
    // the open grid into the Vault, and the encrypted push
    // path syncs its bytes sealed.
    const wantsPrivate = options?.protect || options?.privateRoom;
    if (wantsPrivate && !protectedRoomEnabled(await getProtectedRooms(), 'private')) {
      return {
        status: 'excluded',
        message:
          'Private is off in Settings → Privacy → Protected rooms — not saved privately.',
      };
    }
    const room: ClipRoom | null = wantsPrivate ? 'private' : null;
    // Smart Boards: an open-grid document takes the board
    // its source names, same rule as video (no source
    // identity arrives with a share, so in practice the
    // matcher rarely fires — the rule is uniform anyway).
    // The board is local, like the clip.
    if (room === null) {
      clip.board = await smartBoardAssignment(null, { text: name }, await knownBoardNames());
    }
    await insertLocalClip(clip, { room });
    try {
      await enforceHistoryLimit(await getHistoryLimit());
    } catch {
      // Retention is housekeeping; it never fails a save.
    }
    return { status: 'saved', clip, room };
  } catch (e) {
    // A failed save must not leave its copied bytes behind.
    if (storedName) deleteLocalDocumentFile(storedName);
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't save the shared document. ${detail.slice(0, 120)}` };
  }
}
