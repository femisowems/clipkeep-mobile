import { Directory, File, FileMode, Paths } from 'expo-file-system';

import { localImageFile } from './capture';
import {
  getWifiOnlySync,
  listAllRoomRows,
  rewriteClipPayload,
  type ClipRoom,
} from './db';
import { documentsDir, localDocumentFile } from './document';
import { currentConnection } from './network';
import {
  base64ToBytes,
  BLOB_CHUNK_BYTES,
  bytesToBase64,
  chunkedBlobSize,
  createSha256,
  keyCheckHex,
  openBlob,
  openBlobChunk,
  openContent,
  randomBytes,
  sealBlob,
  sealBlobChunk,
  sealContent,
  sha256Hex,
} from './protected-crypto';
import {
  isDocumentClip,
  isVideoClip,
  type DocumentClip,
  type LocalClip,
  type ProtectedContent,
  type ProtectedEnvelope,
  type SealedBlobCache,
  type StoredClip,
  type VideoClip,
} from './types';
import { localVideoFile, videosDir } from './video';
import { adoptVaultParams, type VaultParams } from './vault-store';

/**
 * The Protected rooms' sync transforms (Dec 10, 2026): how a
 * room row becomes a wire record and back. The rules:
 *
 * - A protected record's content keys NEVER appear on the
 *   wire. Everything content-bearing is inside the envelope's
 *   ciphertext; the backend stores ciphertext only.
 * - A protected tombstone carries no envelope and no content
 *   — a delete is a delete, and scrubbing is total. (The
 *   sealed S3 object is NOT garbage-collected by a delete;
 *   nothing here or in the UI promises cloud erasure.)
 * - A row whose payload is still sealed (pulled, not yet
 *   materialized) pushes back exactly as it arrived.
 * - Image bytes travel sealed, addressed by the ciphertext's
 *   sha256, through the same presign route ordinary images
 *   use — the route never sees a plaintext digest for a
 *   protected clip.
 * - Private video/document bytes travel the same way, with
 *   three differences forced by size and by the closed wire
 *   kind set: the record's wire kind is 'file' with the true
 *   kind inside the sealed content; the blob is chunk-sealed
 *   (see protected-crypto) and presigned as ext 'bin'
 *   (application/octet-stream), so the true name/extension/
 *   MIME type never reach the wire; and sealing, upload,
 *   download and opening all stream through files in bounded
 *   memory — a 200 MB clip never sits in the JS heap whole.
 *   Open-grid video/document clips are untouched: phone-only,
 *   exactly as before.
 * - Materialization happens at vault unlock: sealed payloads
 *   are opened with the stored key and rewritten as ordinary
 *   local payloads (the room column keeps them out of the
 *   open library). Until then they sit sealed — held,
 *   unreadable, and never rendered.
 */

/** The Private-media sync size limit: the 200 MB intake cap,
 *  named in the Private room's footer. Sealed, that is at
 *  most ~209.72 MB of ciphertext — inside the presign
 *  route's signed-size ceiling. A clip over the limit (only
 *  possible from another client) stays local/sealed and
 *  counts as a sync failure, never a silent truncation. */
export const MAX_PRIVATE_MEDIA_BYTES = 200 * 1024 * 1024;

/** The presign extension Private-media blobs travel under. */
export const PRIVATE_MEDIA_BLOB_EXT = 'bin';

export interface SyncProgress {
  phase: 'sealing' | 'uploading' | 'downloading' | 'opening';
  clipId: string;
  /** Display name, when known locally (never sent anywhere). */
  name?: string;
  bytesDone: number;
  bytesTotal: number;
}

export type SyncProgressHandler = (progress: SyncProgress) => void;

export interface BlobTransfer {
  /** Upload bytes under their ciphertext address unless the
   *  server already has that object. */
  upload: (sha256Hex: string, ext: string, bytes: Uint8Array) => Promise<void>;
  /** Download the object at a ciphertext address, or null
   *  when it isn't there. */
  download: (sha256Hex: string, ext: string) => Promise<Uint8Array | null>;
  /** Whether the presign route speaks ext 'bin' yet. The
   *  route is image-only until its media update deploys;
   *  until then Private-media rows DEFER (still dirty, not
   *  failures) and protected image sync is untouched. */
  mediaBlobSupported: () => Promise<boolean>;
  /** Whether an object already sits at a ciphertext address. */
  blobExists: (sha256Hex: string, ext: string) => Promise<boolean>;
  /** Stream a sealed file to its ciphertext address (single
   *  presigned PUT, native upload task — no JS-heap copy).
   *  A no-op when the object already exists. */
  uploadFile: (
    sha256Hex: string,
    ext: string,
    file: File,
    size: number,
    onProgress?: (bytesDone: number, bytesTotal: number) => void,
  ) => Promise<void>;
  /** Stream the object at a ciphertext address into a file.
   *  False when it isn't there. */
  downloadFile: (
    sha256Hex: string,
    ext: string,
    dest: File,
    onProgress?: (bytesDone: number, bytesTotal: number) => void,
  ) => Promise<boolean>;
}

export type SealOutcome =
  | { kind: 'record'; record: StoredClip }
  /** No vault key on this device (parameters missing, bytes
   *  not on this device, or the presign route cannot take
   *  media blobs yet): the row waits, still dirty — never a
   *  failure, never plaintext. */
  | { kind: 'defer' }
  /** Over the named Private-media sync size limit. */
  | { kind: 'tooLarge' };

function isSealed(clip: LocalClip): clip is StoredClip & { protected: ProtectedEnvelope } {
  return 'protected' in clip && clip.protected !== undefined;
}

/** Turn one pending room row into its wire record. */
export async function sealPendingRow(
  clip: LocalClip,
  room: ClipRoom | null,
  key: Uint8Array | null,
  params: VaultParams | null,
  transfer: BlobTransfer,
  onProgress?: SyncProgressHandler,
): Promise<SealOutcome> {
  if (clip.deleted) {
    // A protected tombstone: content-free, envelope-free.
    // A video/document tombstone speaks wire kind 'file',
    // like its live record did.
    if (isVideoClip(clip) || isDocumentClip(clip)) {
      return {
        kind: 'record',
        record: {
          schema: 1,
          id: clip.id,
          kind: 'file',
          ...(clip.sourceApp !== undefined ? { sourceApp: clip.sourceApp } : {}),
          createdAt: clip.createdAt,
          updatedAt: clip.updatedAt,
          pinned: clip.pinned,
          board: null,
          origin: clip.origin,
          deleted: true,
          rev: clip.rev,
          serverUpdatedAt: clip.serverUpdatedAt,
        },
      };
    }
    const { text: _t, linkTitle: _lt, image: _im, ocrText: _o, file: _f, protected: _p, ...rest } =
      clip;
    return { kind: 'record', record: { ...rest, board: null } };
  }
  if (isSealed(clip)) {
    // Still sealed — it rides as it arrived.
    return { kind: 'record', record: clip };
  }
  if (room === null) {
    // A synced Private video/document moved back to the
    // open library: open media never syncs, so the sealed
    // record is tombstoned for every other device while
    // this phone keeps its open copy (applyPullPage knows
    // not to let our own tombstone delete it). No key is
    // needed — a tombstone carries no content.
    if (!isVideoClip(clip) && !isDocumentClip(clip)) return { kind: 'defer' };
    return {
      kind: 'record',
      record: {
        schema: 1,
        id: clip.id,
        kind: 'file',
        ...(clip.sourceApp !== undefined ? { sourceApp: clip.sourceApp } : {}),
        createdAt: clip.createdAt,
        updatedAt: clip.updatedAt,
        pinned: clip.pinned,
        board: null,
        origin: clip.origin,
        deleted: true,
        rev: clip.rev,
        serverUpdatedAt: clip.serverUpdatedAt,
      },
    };
  }
  if (!key || !params) return { kind: 'defer' };
  if (isVideoClip(clip) || isDocumentClip(clip)) {
    return sealMediaRow(clip, room, key, params, transfer, onProgress);
  }

  const content: ProtectedContent = {};
  if (clip.text !== undefined) content.text = clip.text;
  if (clip.linkTitle !== undefined) content.linkTitle = clip.linkTitle;
  if (clip.ocrText !== undefined) content.ocrText = clip.ocrText;
  if (clip.file !== undefined) {
    // File clips sync metadata only — the same posture as the
    // open library (no file-byte route exists for that kind).
    // The name/size are content, so they seal like everything
    // else; bytesSynced stays false, truthfully. (Private
    // video/document clips are the byte-syncing 'file'
    // records; their content carries video/document instead.)
    content.file = { ...clip.file, bytesSynced: false };
  }

  let blob: ProtectedEnvelope['blob'];
  if (clip.image) {
    content.image = clip.image;
    const ext = clip.image.file.split('.').pop()?.toLowerCase() ?? 'png';
    const file = localImageFile(clip.image.sha256, ext);
    if (!file.exists) {
      // The bytes aren't on this device (the clip was created
      // elsewhere and never materialized here). Defer rather
      // than seal a record whose blob descriptor would point
      // at bytes nobody can produce.
      return { kind: 'defer' };
    }
    const sealed = sealBlob(key, await file.bytes());
    await transfer.upload(sealed.sha256Hex, ext, sealed.bytes);
    blob = {
      sha256: sealed.sha256Hex,
      ext,
      size: sealed.bytes.length,
      nonce: bytesToBase64(sealed.nonce),
    };
  }

  const envelope = sealContent(key, params.salt, params.iterations, room, content, blob);
  const {
    text: _t,
    linkTitle: _lt,
    image: _im,
    ocrText: _o,
    file: _f,
    isSnippet: _s,
    ...rest
  } = clip;
  return {
    kind: 'record',
    record: { ...rest, board: null, protected: envelope },
  };
}

// MARK: - Private video/document sealing

function sealedTempFile(clipId: string): File {
  const dir = new Directory(Paths.cache, 'clipkeep-sealed');
  dir.create({ idempotent: true, intermediates: true });
  return new File(dir, `${clipId}.bin`);
}

function removeQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // A leftover temp file in cache is the OS's to reclaim.
  }
}

interface ChunkedSealResult {
  plaintextSha256: string;
  ciphertextSha256: string;
  ciphertextSize: number;
  plaintextSize: number;
}

/** Seal a file chunk by chunk into a temp ciphertext file,
 *  hashing both sides as they stream. Bounded memory: one
 *  chunk in the heap at a time, whatever the file size. */
async function sealFileChunked(
  key: Uint8Array,
  baseNonce: Uint8Array,
  chunkSize: number,
  source: File,
  dest: File,
  onProgress?: (bytesDone: number) => void,
): Promise<ChunkedSealResult> {
  dest.create({ overwrite: true });
  const reader = source.open(FileMode.ReadOnly);
  const writer = dest.open(FileMode.WriteOnly);
  const plainHash = createSha256();
  const cipherHash = createSha256();
  let plaintextSize = 0;
  let ciphertextSize = 0;
  try {
    let index = 0;
    for (;;) {
      const chunk = await reader.readBytes(chunkSize);
      if (chunk.length === 0 && index > 0) break;
      plainHash.update(chunk);
      plaintextSize += chunk.length;
      const sealed = sealBlobChunk(key, baseNonce, index, chunk);
      cipherHash.update(sealed);
      ciphertextSize += sealed.length;
      await writer.writeBytes(sealed);
      onProgress?.(plaintextSize);
      index += 1;
      if (chunk.length < chunkSize) break;
    }
  } finally {
    reader.close();
    writer.close();
  }
  return {
    plaintextSha256: plainHash.digestHex(),
    ciphertextSha256: cipherHash.digestHex(),
    ciphertextSize,
    plaintextSize,
  };
}

/** Open a chunked ciphertext file into a plaintext temp file,
 *  verifying every chunk's GCM tag as it streams and hashing
 *  both sides. The caller checks the hashes against the
 *  envelope/content before moving the plaintext into place —
 *  a partial or tampered object never materializes. */
async function openFileChunked(
  key: Uint8Array,
  baseNonce: Uint8Array,
  chunkSize: number,
  source: File,
  dest: File,
  plaintextSize: number,
  onProgress?: (bytesDone: number) => void,
): Promise<{ plaintextSha256: string; ciphertextSha256: string }> {
  dest.create({ overwrite: true });
  const reader = source.open(FileMode.ReadOnly);
  const writer = dest.open(FileMode.WriteOnly);
  const plainHash = createSha256();
  const cipherHash = createSha256();
  try {
    const chunks = Math.max(1, Math.ceil(plaintextSize / chunkSize));
    let remaining = plaintextSize;
    for (let index = 0; index < chunks; index += 1) {
      const plainLength = Math.min(chunkSize, remaining);
      const sealed = await reader.readBytes(plainLength + 16);
      if (sealed.length !== plainLength + 16) {
        throw new Error('Protected media blob is truncated.');
      }
      cipherHash.update(sealed);
      const plain = openBlobChunk(key, baseNonce, index, sealed);
      plainHash.update(plain);
      await writer.writeBytes(plain);
      remaining -= plainLength;
      onProgress?.(plaintextSize - remaining);
    }
  } finally {
    reader.close();
    writer.close();
  }
  return {
    plaintextSha256: plainHash.digestHex(),
    ciphertextSha256: cipherHash.digestHex(),
  };
}

async function hashFileStreaming(file: File): Promise<string> {
  const hash = createSha256();
  const reader = file.open(FileMode.ReadOnly);
  try {
    for (;;) {
      const chunk = await reader.readBytes(BLOB_CHUNK_BYTES);
      if (chunk.length === 0) break;
      hash.update(chunk);
      if (chunk.length < BLOB_CHUNK_BYTES) break;
    }
  } finally {
    reader.close();
  }
  return hash.digestHex();
}

async function sealMediaRow(
  clip: VideoClip | DocumentClip,
  room: ClipRoom,
  key: Uint8Array,
  params: VaultParams,
  transfer: BlobTransfer,
  onProgress?: SyncProgressHandler,
): Promise<SealOutcome> {
  const media = isVideoClip(clip) ? clip.video : clip.document;
  const local = isVideoClip(clip)
    ? localVideoFile(clip.video.file)
    : localDocumentFile(clip.document.file);
  if (!local.exists) {
    // Bytes aren't on this device — defer, like a protected
    // image whose file never materialized here.
    return { kind: 'defer' };
  }
  const plaintextSize = local.size ?? media.size;
  if (plaintextSize > MAX_PRIVATE_MEDIA_BYTES) return { kind: 'tooLarge' };

  // Capability gate: until the presign route speaks 'bin',
  // media rows defer untouched — no sealing work burned, no
  // failure counted, protected images unaffected. The first
  // sync after the route deploys picks them up on its own.
  if (!(await transfer.mediaBlobSupported())) return { kind: 'defer' };

  const keyCheck = keyCheckHex(key);
  const cache = media.sealedBlob;
  const cacheValid =
    cache !== undefined &&
    cache.keyCheck === keyCheck &&
    cache.ext === PRIVATE_MEDIA_BLOB_EXT &&
    cache.plaintextSize === plaintextSize &&
    Number.isInteger(cache.chunkSize) &&
    cache.chunkSize > 0;

  let descriptor: NonNullable<ProtectedEnvelope['blob']>;
  let plaintextSha256: string;
  const temp = sealedTempFile(clip.id);
  try {
    if (cacheValid && (await transfer.blobExists(cache.sha256, PRIVATE_MEDIA_BLOB_EXT))) {
      // The sealed object is already in the cloud under this
      // key: a metadata-only mutation re-pushes the envelope
      // without touching the bytes at all.
      descriptor = {
        sha256: cache.sha256,
        ext: PRIVATE_MEDIA_BLOB_EXT,
        size: cache.size,
        nonce: cache.nonce,
        chunkSize: cache.chunkSize,
      };
      plaintextSha256 = cache.plaintextSha256;
    } else {
      // Seal (or deterministically re-seal under the cached
      // nonce, reproducing the identical ciphertext address
      // after a failed upload). The cache is persisted BEFORE
      // the upload, so a partial-upload failure loses nothing:
      // the local clip is untouched, the row stays dirty, and
      // the retry dedupes against whatever landed.
      const baseNonce = cacheValid ? base64ToBytes(cache.nonce) : randomBytes(12);
      const chunkSize = cacheValid ? cache.chunkSize : BLOB_CHUNK_BYTES;
      const sealed = await sealFileChunked(key, baseNonce, chunkSize, local, temp, (done) =>
        onProgress?.({
          phase: 'sealing',
          clipId: clip.id,
          name: media.name,
          bytesDone: done,
          bytesTotal: plaintextSize,
        }),
      );
      if (sealed.plaintextSize !== plaintextSize) {
        throw new Error('Protected media changed size while sealing.');
      }
      plaintextSha256 = sealed.plaintextSha256;
      const nextCache: SealedBlobCache = {
        sha256: sealed.ciphertextSha256,
        ext: PRIVATE_MEDIA_BLOB_EXT,
        size: sealed.ciphertextSize,
        nonce: bytesToBase64(baseNonce),
        chunkSize,
        plaintextSha256,
        plaintextSize,
        keyCheck,
      };
      const updated: VideoClip | DocumentClip = isVideoClip(clip)
        ? { ...clip, video: { ...clip.video, size: plaintextSize, sha256: plaintextSha256, sealedBlob: nextCache } }
        : {
            ...clip,
            document: { ...clip.document, size: plaintextSize, sha256: plaintextSha256, sealedBlob: nextCache },
          };
      await rewriteClipPayload(updated);
      await transfer.uploadFile(
        sealed.ciphertextSha256,
        PRIVATE_MEDIA_BLOB_EXT,
        temp,
        sealed.ciphertextSize,
        (done, total) =>
          onProgress?.({
            phase: 'uploading',
            clipId: clip.id,
            name: media.name,
            bytesDone: done,
            bytesTotal: total,
          }),
      );
      descriptor = {
        sha256: sealed.ciphertextSha256,
        ext: PRIVATE_MEDIA_BLOB_EXT,
        size: sealed.ciphertextSize,
        nonce: nextCache.nonce,
        chunkSize,
      };
    }
  } finally {
    removeQuietly(temp);
  }

  const content: ProtectedContent = isVideoClip(clip)
    ? {
        video: {
          file: clip.video.file,
          name: clip.video.name,
          size: plaintextSize,
          sha256: plaintextSha256,
          ...(clip.video.mimeType !== undefined ? { mimeType: clip.video.mimeType } : {}),
          ...(clip.video.durationMs !== undefined ? { durationMs: clip.video.durationMs } : {}),
          ...(clip.video.width !== undefined ? { width: clip.video.width } : {}),
          ...(clip.video.height !== undefined ? { height: clip.video.height } : {}),
        },
      }
    : {
        document: {
          file: clip.document.file,
          name: clip.document.name,
          size: plaintextSize,
          sha256: plaintextSha256,
          mimeType: clip.document.mimeType,
        },
      };
  const envelope = sealContent(key, params.salt, params.iterations, room, content, descriptor);
  return {
    kind: 'record',
    record: {
      schema: 1,
      id: clip.id,
      // Wire kind 'file': the backend's kind set is closed,
      // and the true kind is inside the sealed content.
      kind: 'file',
      ...(clip.sourceApp !== undefined ? { sourceApp: clip.sourceApp } : {}),
      createdAt: clip.createdAt,
      updatedAt: clip.updatedAt,
      pinned: clip.pinned,
      board: null,
      origin: clip.origin,
      deleted: false,
      protected: envelope,
      rev: clip.rev,
      serverUpdatedAt: clip.serverUpdatedAt,
    },
  };
}

// MARK: - Materialization (vault unlock)

/** Open every sealed room row with the vault key, rewriting
 *  payloads to their plaintext local form (room column
 *  untouched). Image bytes are fetched by their ciphertext
 *  address, verified against the ciphertext digest in the
 *  envelope, opened, verified against the plaintext digest
 *  in the content, and stored under that digest. Private
 *  video/document bytes stream down to a temp file, open
 *  chunk by chunk into a `.part` file, and move into place
 *  only after both digests verify — the row then rewrites
 *  to its local video/document shape. Rows that fail (wrong
 *  key, missing blob, digest mismatch) stay sealed and
 *  count as failed; media rows held by the Wi-Fi-only gate
 *  on a cellular connection count as deferred (the PIN-
 *  change path forces the download — rotation must open
 *  everything). */
export async function materializeProtectedClips(
  key: Uint8Array,
  transfer: BlobTransfer,
  options?: { onProgress?: SyncProgressHandler; forceMediaDownload?: boolean },
): Promise<{ materialized: number; failed: number; deferred: number }> {
  const rows = await listAllRoomRows();
  let materialized = 0;
  let failed = 0;
  let deferred = 0;
  const deferMediaDownload =
    !options?.forceMediaDownload &&
    (await getWifiOnlySync()) &&
    (await currentConnection()) === 'cellular';
  for (const { clip } of rows) {
    if (!isSealed(clip)) continue;
    const envelope = clip.protected;
    if (!envelope) continue;
    try {
      const content = openContent(key, envelope);
      // Never strip an envelope whose content this build
      // does not fully understand (a newer client's keys):
      // the row stays sealed for a build that does.
      const knownKeys = ['text', 'linkTitle', 'ocrText', 'image', 'file', 'video', 'document'];
      if (!Object.keys(content).every((k) => knownKeys.includes(k))) {
        throw new Error('Protected content has keys this build does not know.');
      }
      if (content.video || content.document) {
        const outcome = await materializeMediaClip(
          clip,
          content,
          envelope,
          key,
          transfer,
          deferMediaDownload,
          options?.onProgress,
        );
        if (outcome === 'deferred') {
          deferred += 1;
          continue;
        }
        materialized += 1;
        continue;
      }
      if (content.image && envelope.blob) {
        const ext = envelope.blob.ext;
        const local = localImageFile(content.image.sha256, ext);
        if (!local.exists) {
          const ciphertext = await transfer.download(envelope.blob.sha256, ext);
          if (!ciphertext) throw new Error('Protected image bytes are not in the cloud.');
          if (sha256Hex(ciphertext) !== envelope.blob.sha256) {
            throw new Error('Protected image failed its ciphertext integrity check.');
          }
          const bytes = openBlob(key, base64ToBytes(envelope.blob.nonce), ciphertext);
          if (sha256Hex(bytes) !== content.image.sha256) {
            throw new Error('Protected image failed its integrity check.');
          }
          new Directory(Paths.document, 'clipkeep-images').create({
            idempotent: true,
            intermediates: true,
          });
          local.create({ overwrite: true });
          local.write(bytes);
        }
      }
      const { protected: _p, ...rest } = clip;
      const plain: StoredClip = { ...rest };
      if (content.text !== undefined) plain.text = content.text;
      if (content.linkTitle !== undefined) plain.linkTitle = content.linkTitle;
      if (content.ocrText !== undefined) plain.ocrText = content.ocrText;
      if (content.image !== undefined) plain.image = content.image;
      if (content.file !== undefined) plain.file = content.file;
      await rewriteClipPayload(plain);
      materialized += 1;
    } catch {
      failed += 1;
    }
  }
  return { materialized, failed, deferred };
}

/** A stored file name from sealed content, made safe to join
 *  onto a directory: plain basename characters only, no
 *  traversal. Anything else falls back to the clip id plus
 *  a sanitized extension. */
function safeStoredName(clipId: string, file: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) && !file.includes('..')) return file;
  const ext = file.split('.').pop()?.toLowerCase() ?? '';
  return /^[a-z0-9]{1,10}$/.test(ext) ? `${clipId}.${ext}` : `${clipId}.bin`;
}

async function materializeMediaClip(
  clip: StoredClip,
  content: ProtectedContent,
  envelope: ProtectedEnvelope,
  key: Uint8Array,
  transfer: BlobTransfer,
  deferMediaDownload: boolean,
  onProgress?: SyncProgressHandler,
): Promise<'materialized' | 'deferred'> {
  const blob = envelope.blob;
  const media = content.video ?? content.document;
  if (!blob || !media) throw new Error('Protected media record has no sealed blob.');
  if (blob.ext !== PRIVATE_MEDIA_BLOB_EXT) {
    throw new Error('Protected media blob is not a bin object.');
  }
  const chunkSize = blob.chunkSize;
  if (
    chunkSize === undefined ||
    !Number.isInteger(chunkSize) ||
    chunkSize <= 0 ||
    chunkSize > 16 * 1024 * 1024
  ) {
    throw new Error('Protected media blob has no usable chunk size.');
  }
  if (media.size > MAX_PRIVATE_MEDIA_BYTES) {
    throw new Error('Protected media exceeds the sync size limit.');
  }
  if (!/^[a-f0-9]{64}$/.test(media.sha256) || !/^[a-f0-9]{64}$/.test(blob.sha256)) {
    throw new Error('Protected media digests are malformed.');
  }
  if (blob.size !== chunkedBlobSize(media.size, chunkSize)) {
    throw new Error('Protected media blob size does not match its content.');
  }

  const isVideo = content.video !== undefined;
  const storedName = safeStoredName(clip.id, media.file);
  const dir = isVideo ? videosDir() : documentsDir();
  dir.create({ idempotent: true, intermediates: true });
  const dest = new File(dir, storedName);

  const alreadyHere =
    dest.exists &&
    (dest.size ?? -1) === media.size &&
    (await hashFileStreaming(dest)) === media.sha256;
  if (!alreadyHere) {
    if (deferMediaDownload) return 'deferred';
    const temp = sealedTempFile(clip.id);
    const part = new File(dir, `${storedName}.part`);
    try {
      const downloaded = await transfer.downloadFile(
        blob.sha256,
        PRIVATE_MEDIA_BLOB_EXT,
        temp,
        (done, total) =>
          onProgress?.({
            phase: 'downloading',
            clipId: clip.id,
            name: media.name,
            bytesDone: done,
            bytesTotal: total,
          }),
      );
      if (!downloaded) throw new Error('Protected media bytes are not in the cloud.');
      if ((temp.size ?? -1) !== blob.size) {
        throw new Error('Protected media download is incomplete.');
      }
      const opened = await openFileChunked(
        key,
        base64ToBytes(blob.nonce),
        chunkSize,
        temp,
        part,
        media.size,
        (done) =>
          onProgress?.({
            phase: 'opening',
            clipId: clip.id,
            name: media.name,
            bytesDone: done,
            bytesTotal: media.size,
          }),
      );
      if (opened.ciphertextSha256 !== blob.sha256) {
        throw new Error('Protected media failed its ciphertext integrity check.');
      }
      if (opened.plaintextSha256 !== media.sha256) {
        throw new Error('Protected media failed its integrity check.');
      }
      if (dest.exists) dest.delete();
      part.move(dest);
    } finally {
      removeQuietly(temp);
      removeQuietly(part);
    }
  }

  const cache: SealedBlobCache = {
    sha256: blob.sha256,
    ext: PRIVATE_MEDIA_BLOB_EXT,
    size: blob.size,
    nonce: blob.nonce,
    chunkSize,
    plaintextSha256: media.sha256,
    plaintextSize: media.size,
    keyCheck: keyCheckHex(key),
  };
  const base = {
    schema: 1 as const,
    id: clip.id,
    ...(clip.sourceApp !== undefined ? { sourceApp: clip.sourceApp } : {}),
    createdAt: clip.createdAt,
    updatedAt: clip.updatedAt,
    pinned: clip.pinned,
    board: null,
    origin: clip.origin,
    deleted: false,
    rev: clip.rev,
    serverUpdatedAt: clip.serverUpdatedAt,
  };
  const local: VideoClip | DocumentClip = content.video
    ? {
        ...base,
        kind: 'video',
        video: {
          file: storedName,
          name: content.video.name,
          size: content.video.size,
          ...(content.video.durationMs !== undefined
            ? { durationMs: content.video.durationMs }
            : {}),
          ...(content.video.width !== undefined ? { width: content.video.width } : {}),
          ...(content.video.height !== undefined ? { height: content.video.height } : {}),
          sha256: content.video.sha256,
          ...(content.video.mimeType !== undefined
            ? { mimeType: content.video.mimeType }
            : {}),
          sealedBlob: cache,
        },
      }
    : {
        ...base,
        kind: 'document',
        document: {
          file: storedName,
          name: content.document!.name,
          size: content.document!.size,
          mimeType: content.document!.mimeType,
          sha256: content.document!.sha256,
          sealedBlob: cache,
        },
      };
  await rewriteClipPayload(local);
  return 'materialized';
}

/** Whether the key opens any sealed row in the store — the
 *  passphrase check for a device whose vault arrived by sync
 *  (no local check value yet). */
export async function verifyKeyAgainstStore(key: Uint8Array): Promise<boolean> {
  const rows = await listAllRoomRows();
  for (const { clip } of rows) {
    if (!isSealed(clip) || !clip.protected) continue;
    try {
      openContent(key, clip.protected);
      return true;
    } catch {
      // Not this envelope — keep looking.
    }
  }
  return false;
}

/** Learn the vault's parameters from the first sealed row in
 *  the store (the envelopes carry the salt + iterations).
 *  Called after pulls: a device that has never set up a vault
 *  adopts them, so its passphrase prompt derives the right
 *  key. First writer wins — an existing setup is kept. */
export async function adoptVaultParamsFromStore(): Promise<void> {
  const rows = await listAllRoomRows();
  for (const { clip } of rows) {
    if (!isSealed(clip) || !clip.protected) continue;
    await adoptVaultParams(base64ToBytes(clip.protected.kdfSalt), clip.protected.iter);
    return;
  }
}
