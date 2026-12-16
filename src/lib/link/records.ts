import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Directory, File, FileMode, Paths } from 'expo-file-system';

import { localImageFile } from '../capture';
import { listAllLinkRows, rewriteClipPayload, type ClipRoom } from '../db';
import { localDocumentFile } from '../document';
import {
  base64ToBytes,
  BLOB_CHUNK_BYTES as SEAL_CHUNK_BYTES,
  bytesToBase64,
  createSha256,
  keyCheckHex,
  sealBlob,
  sealBlobChunk,
  sealContent,
  sha256Hex,
} from '../protected-crypto';
import type { BlobTransfer } from '../protected-sync';
import {
  isDocumentClip,
  isVideoClip,
  type ClipRecord,
  type DocumentClip,
  type LocalClip,
  type ProtectedContent,
  type ProtectedEnvelope,
  type SealedBlobCache,
  type StoredClip,
  type VideoClip,
} from '../types';
import { localVideoFile } from '../video';
import { getStoredVaultKey, getVaultParams, type VaultParams } from '../vault-store';
import { BLOB_CHUNK_BYTES, digestOf, type DigestEntry } from './protocol';

/**
 * The library in link wire form, and the blobs behind it.
 *
 * The link carries the exact schema:1 records cloud sync
 * carries — open records as they are, Protected records as
 * sealed envelopes, tombstones as tombstones. The one
 * difference from the cloud push path is determinism: cloud
 * sealing uses fresh random nonces because it only seals
 * dirty rows, but a link digest is built from the whole
 * library every round, so re-sealing with random nonces
 * would churn every protected record's hash and the peers
 * would re-request the whole Protected library each time.
 * Link sealing therefore derives each nonce from the vault
 * key and the content hash (HMAC-SHA256, truncated): the
 * same content seals to the identical envelope every round,
 * and different content gets a different nonce, so AES-GCM
 * nonce reuse across distinct plaintexts does not occur.
 * A record received sealed is stored and re-served verbatim
 * regardless — determinism only governs records this device
 * seals itself.
 *
 * Blobs (open image bytes, Protected ciphertext) are
 * addressed by SHA-256 and served from, in order: the link
 * blob cache (ciphertext received over a link, kept so it
 * can be re-served and materialized), the local image file,
 * or a deterministic re-seal of local plaintext. Received
 * blobs land in the cache, are digest-verified, and only
 * then placed (open images) or materialized (Protected,
 * after vault unlock — the existing behaviour).
 */

export interface BlobSource {
  hash: string;
  size: number | null;
  chunks: () => AsyncGenerator<Uint8Array>;
}

export interface LinkLibrary {
  records: Map<string, ClipRecord>;
  digest: DigestEntry[];
  blobs: Map<string, BlobSource>;
  /** Room rows that could not be sealed (no vault key on
   *  this device, or bytes missing) and were left out of
   *  the digest. The peer's older version, if it sends one,
   *  still loses to the local row on apply. */
  deferred: number;
}

function blobCacheDir(): Directory {
  const dir = new Directory(Paths.document, 'clipkeep-link-blobs');
  dir.create({ idempotent: true, intermediates: true });
  return dir;
}

export function cachedBlobFile(hash: string): File {
  return new File(blobCacheDir(), `${hash}.bin`);
}

function fileChunks(file: File): AsyncGenerator<Uint8Array> {
  return (async function* () {
    const reader = file.open(FileMode.ReadOnly);
    try {
      for (;;) {
        const chunk = await reader.readBytes(BLOB_CHUNK_BYTES);
        if (chunk.length === 0) break;
        yield chunk;
        if (chunk.length < BLOB_CHUNK_BYTES) break;
      }
    } finally {
      reader.close();
    }
  })();
}

function bytesChunks(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  return (async function* () {
    for (let offset = 0; offset < bytes.length; offset += BLOB_CHUNK_BYTES) {
      yield bytes.slice(offset, offset + BLOB_CHUNK_BYTES);
    }
    if (bytes.length === 0) yield new Uint8Array(0);
  })();
}

/** The deterministic link-sealing nonce for one piece of
 *  content: HMAC-SHA256(vaultKey, label ‖ contentHash)[:12]. */
function linkNonce(key: Uint8Array, label: string, contentHashHex: string): Uint8Array {
  return hmac(sha256, key, utf8ToBytes(`clipkeep-link-${label}:${contentHashHex}`)).slice(0, 12);
}

function isSealed(clip: LocalClip): clip is StoredClip & { protected: ProtectedEnvelope } {
  return 'protected' in clip && clip.protected !== undefined;
}

function stripServerFields(clip: StoredClip): ClipRecord {
  const { rev: _rev, serverUpdatedAt: _srv, ...rest } = clip;
  return rest;
}

function tombstoneOf(clip: LocalClip): ClipRecord {
  if (isVideoClip(clip) || isDocumentClip(clip)) {
    return {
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
    };
  }
  const { text: _t, linkTitle: _lt, image: _im, ocrText: _o, file: _f, protected: _p, ...rest } =
    stripServerFields(clip);
  return { ...rest, board: null, deleted: true };
}

/** Build the whole library in wire form. Sealing room rows
 *  needs the vault key; without one, sealed rows still ride
 *  verbatim and plaintext room rows defer (counted, never
 *  sent in the clear — there is no plaintext fallback). */
export async function buildLinkLibrary(): Promise<LinkLibrary> {
  const rows = await listAllLinkRows();
  const key = await getStoredVaultKey();
  const params = await getVaultParams();
  const records = new Map<string, ClipRecord>();
  const blobs = new Map<string, BlobSource>();
  let deferred = 0;

  const addBlob = (source: BlobSource) => {
    if (!blobs.has(source.hash)) blobs.set(source.hash, source);
  };
  const addCachedBlob = (hash: string, size: number | null) => {
    const file = cachedBlobFile(hash);
    if (file.exists) {
      addBlob({ hash, size: file.size ?? size, chunks: () => fileChunks(file) });
      return true;
    }
    return false;
  };

  for (const { clip, room } of rows) {
    if (clip.deleted) {
      // Tombstones always travel, room or not: a delete the
      // peer never hears about is a clip that resurrects.
      // A never-synced open-media tombstone is the exception
      // that proves it — open media never left this phone,
      // unless it was Private and moved back out
      // (unprotectPending), in which case the sealed record
      // it owes a tombstone for is exactly what travels.
      if ((isVideoClip(clip) || isDocumentClip(clip)) && room === null) {
        const media = isVideoClip(clip) ? clip.video : clip.document;
        if (!media.unprotectPending) continue;
      }
      records.set(clip.id, tombstoneOf(clip));
      continue;
    }

    if (room === null) {
      if (isVideoClip(clip) || isDocumentClip(clip)) {
        // Open-library video/document clips are phone-only:
        // the wire kind set is closed and has no video kind,
        // the same rule cloud sync follows. In the Private
        // room they travel sealed (below). The one wire
        // truth an open media clip can owe is the unprotect
        // tombstone for its former sealed record.
        const media = isVideoClip(clip) ? clip.video : clip.document;
        if (media.unprotectPending) records.set(clip.id, tombstoneOf(clip));
        continue;
      }
      const record = stripServerFields(clip);
      records.set(record.id, record);
      if (record.image) {
        const ext = record.image.file.split('.').pop()?.toLowerCase() ?? 'png';
        const file = localImageFile(record.image.sha256, ext);
        if (file.exists) {
          addBlob({
            hash: record.image.sha256,
            size: file.size ?? null,
            chunks: () => fileChunks(file),
          });
        }
      }
      continue;
    }

    // Protected-room row.
    if (isSealed(clip)) {
      const record = stripServerFields(clip);
      records.set(record.id, record);
      const blob = clip.protected.blob;
      if (blob) addCachedBlob(blob.sha256, blob.size);
      continue;
    }
    if (!key || !params) {
      deferred += 1;
      continue;
    }
    try {
      const sealed = await sealRoomRowForLink(clip, room, key, params, addBlob);
      if (sealed) records.set(sealed.id, sealed);
      else deferred += 1;
    } catch {
      deferred += 1;
    }
  }

  return { records, digest: digestOf(records.values()), blobs, deferred };
}

async function sealRoomRowForLink(
  clip: LocalClip,
  room: ClipRoom,
  key: Uint8Array,
  params: VaultParams,
  addBlob: (source: BlobSource) => void,
): Promise<ClipRecord | null> {
  if (isVideoClip(clip) || isDocumentClip(clip)) {
    return sealMediaRowForLink(clip, room, key, params, addBlob);
  }
  const content: ProtectedContent = {};
  if (clip.text !== undefined) content.text = clip.text;
  if (clip.linkTitle !== undefined) content.linkTitle = clip.linkTitle;
  if (clip.ocrText !== undefined) content.ocrText = clip.ocrText;
  if (clip.file !== undefined) content.file = { ...clip.file, bytesSynced: false };

  let blob: ProtectedEnvelope['blob'];
  if (clip.image) {
    content.image = clip.image;
    const ext = clip.image.file.split('.').pop()?.toLowerCase() ?? 'png';
    const file = localImageFile(clip.image.sha256, ext);
    if (!file.exists) return null;
    const plaintext = await file.bytes();
    const sealed = sealBlob(
      key,
      plaintext,
      linkNonce(key, 'blob', clip.image.sha256),
    );
    // Keep the ciphertext in the link cache so it can be
    // served without re-sealing, and materialized later.
    const cache = cachedBlobFile(sealed.sha256Hex);
    if (!cache.exists) {
      cache.create({ overwrite: true });
      cache.write(sealed.bytes);
    }
    addBlob({
      hash: sealed.sha256Hex,
      size: sealed.bytes.length,
      chunks: () => bytesChunks(sealed.bytes),
    });
    blob = {
      sha256: sealed.sha256Hex,
      ext,
      size: sealed.bytes.length,
      nonce: bytesToBase64(sealed.nonce),
    };
  }

  const contentHash = bytesToHex(sha256(utf8ToBytes(JSON.stringify(content))));
  const envelope = sealContent(
    key,
    params.salt,
    params.iterations,
    room,
    content,
    blob,
    linkNonce(key, 'seal', `${clip.id}:${contentHash}`),
  );
  const {
    text: _t,
    linkTitle: _lt,
    image: _im,
    ocrText: _o,
    file: _f,
    isSnippet: _s,
    ...rest
  } = stripServerFields(clip);
  return { ...rest, board: null, protected: envelope };
}

/** Private video/document row: the sealed 'file' record,
 *  with the chunk-sealed blob served from the link cache or
 *  re-sealed deterministically from the plaintext file.
 *  The sealed-blob cache descriptor on the clip (shared
 *  with cloud sync) pins nonce/chunking when present, so
 *  the ciphertext address is the same one the cloud holds. */
async function sealMediaRowForLink(
  clip: VideoClip | DocumentClip,
  room: ClipRoom,
  key: Uint8Array,
  params: VaultParams,
  addBlob: (source: BlobSource) => void,
): Promise<ClipRecord | null> {
  const media = isVideoClip(clip) ? clip.video : clip.document;
  const local = isVideoClip(clip)
    ? localVideoFile(clip.video.file)
    : localDocumentFile(clip.document.file);
  if (!local.exists) return null;
  const plaintextSize = local.size ?? media.size;

  const cache = media.sealedBlob;
  const cacheValid =
    cache !== undefined &&
    cache.keyCheck === keyCheckHex(key) &&
    cache.plaintextSize === plaintextSize &&
    Number.isInteger(cache.chunkSize) &&
    cache.chunkSize > 0;

  let descriptor: NonNullable<ProtectedEnvelope['blob']>;
  let plaintextSha256: string;
  if (cacheValid) {
    descriptor = {
      sha256: cache.sha256,
      ext: 'bin',
      size: cache.size,
      nonce: cache.nonce,
      chunkSize: cache.chunkSize,
    };
    plaintextSha256 = cache.plaintextSha256;
    const cached = cachedBlobFile(cache.sha256);
    if (cached.exists) {
      addBlob({ hash: cache.sha256, size: cache.size, chunks: () => fileChunks(cached) });
    } else {
      // Re-seal on demand, chunk by chunk, straight into
      // the link stream — a 200 MB clip never sits in the
      // heap, and the deterministic nonce reproduces the
      // exact ciphertext the descriptor addresses.
      const baseNonce = base64ToBytes(cache.nonce);
      addBlob({
        hash: cache.sha256,
        size: cache.size,
        chunks: () => resealChunks(key, baseNonce, cache.chunkSize, local),
      });
    }
  } else {
    // No usable descriptor: hash the plaintext, derive the
    // nonce from it, seal into the link cache once, and
    // record the descriptor on the clip (the same cache
    // cloud sync maintains) so the next round is stable.
    plaintextSha256 = await hashFile(local);
    const baseNonce = linkNonce(key, 'media', `${clip.id}:${plaintextSha256}`);
    const chunkSize = SEAL_CHUNK_BYTES;
    const temp = new File(blobCacheDir(), `${clip.id}.sealing`);
    const sealed = await sealFileToCache(key, baseNonce, chunkSize, local, temp);
    const cacheFile = cachedBlobFile(sealed.ciphertextSha256);
    if (cacheFile.exists) temp.delete();
    else temp.move(cacheFile);
    const nextCache: SealedBlobCache = {
      sha256: sealed.ciphertextSha256,
      ext: 'bin',
      size: sealed.ciphertextSize,
      nonce: bytesToBase64(baseNonce),
      chunkSize,
      plaintextSha256,
      plaintextSize,
      keyCheck: keyCheckHex(key),
    };
    const updated: VideoClip | DocumentClip = isVideoClip(clip)
      ? { ...clip, video: { ...clip.video, size: plaintextSize, sha256: plaintextSha256, sealedBlob: nextCache } }
      : { ...clip, document: { ...clip.document, size: plaintextSize, sha256: plaintextSha256, sealedBlob: nextCache } };
    await rewriteClipPayload(updated);
    descriptor = {
      sha256: sealed.ciphertextSha256,
      ext: 'bin',
      size: sealed.ciphertextSize,
      nonce: nextCache.nonce,
      chunkSize,
    };
    addBlob({
      hash: sealed.ciphertextSha256,
      size: sealed.ciphertextSize,
      chunks: () => fileChunks(cacheFile),
    });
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
  const contentHash = bytesToHex(sha256(utf8ToBytes(JSON.stringify(content))));
  const envelope = sealContent(
    key,
    params.salt,
    params.iterations,
    room,
    content,
    descriptor,
    linkNonce(key, 'seal', `${clip.id}:${contentHash}`),
  );
  return {
    schema: 1,
    id: clip.id,
    kind: 'file',
    ...(clip.sourceApp !== undefined ? { sourceApp: clip.sourceApp } : {}),
    createdAt: clip.createdAt,
    updatedAt: clip.updatedAt,
    pinned: clip.pinned,
    board: null,
    origin: clip.origin,
    deleted: false,
    protected: envelope,
  };
}

/** Yield a plaintext file re-sealed chunk by chunk, split
 *  into link-sized pieces. */
async function* resealChunks(
  key: Uint8Array,
  baseNonce: Uint8Array,
  chunkSize: number,
  source: File,
): AsyncGenerator<Uint8Array> {
  const reader = source.open(FileMode.ReadOnly);
  try {
    let index = 0;
    for (;;) {
      const chunk = await reader.readBytes(chunkSize);
      if (chunk.length === 0 && index > 0) break;
      const sealed = sealBlobChunk(key, baseNonce, index, chunk);
      for (let offset = 0; offset < sealed.length; offset += BLOB_CHUNK_BYTES) {
        yield sealed.slice(offset, offset + BLOB_CHUNK_BYTES);
      }
      index += 1;
      if (chunk.length < chunkSize) break;
    }
  } finally {
    reader.close();
  }
}

async function sealFileToCache(
  key: Uint8Array,
  baseNonce: Uint8Array,
  chunkSize: number,
  source: File,
  dest: File,
): Promise<{ ciphertextSha256: string; ciphertextSize: number }> {
  dest.create({ overwrite: true });
  const reader = source.open(FileMode.ReadOnly);
  const writer = dest.open(FileMode.WriteOnly);
  const cipherHash = createSha256();
  let ciphertextSize = 0;
  try {
    let index = 0;
    for (;;) {
      const chunk = await reader.readBytes(chunkSize);
      if (chunk.length === 0 && index > 0) break;
      const sealed = sealBlobChunk(key, baseNonce, index, chunk);
      cipherHash.update(sealed);
      ciphertextSize += sealed.length;
      await writer.writeBytes(sealed);
      index += 1;
      if (chunk.length < chunkSize) break;
    }
  } finally {
    reader.close();
    writer.close();
  }
  return { ciphertextSha256: cipherHash.digestHex(), ciphertextSize };
}

async function hashFile(file: File): Promise<string> {
  const hash = createSha256();
  const reader = file.open(FileMode.ReadOnly);
  try {
    for (;;) {
      const chunk = await reader.readBytes(SEAL_CHUNK_BYTES);
      if (chunk.length === 0) break;
      hash.update(chunk);
      if (chunk.length < SEAL_CHUNK_BYTES) break;
    }
  } finally {
    reader.close();
  }
  return hash.digestHex();
}

// MARK: - Receiving blobs

/** Blob hashes this device is missing: open images whose
 *  bytes never arrived, and sealed Protected blobs whose
 *  ciphertext is not in the link cache. A materialized
 *  Protected row whose image file is missing cannot name
 *  its ciphertext hash (the envelope is gone once opened),
 *  so it is not wanted here — the cloud materialization
 *  path has the same shape, and the record itself is safe. */
export async function missingBlobHashes(): Promise<string[]> {
  const rows = await listAllLinkRows();
  const missing = new Set<string>();
  for (const { clip, room } of rows) {
    if (clip.deleted) continue;
    if (room === null && !isVideoClip(clip) && !isDocumentClip(clip) && clip.image) {
      const ext = clip.image.file.split('.').pop()?.toLowerCase() ?? 'png';
      if (!localImageFile(clip.image.sha256, ext).exists) missing.add(clip.image.sha256);
    }
    if (isSealed(clip) && clip.protected.blob) {
      if (!cachedBlobFile(clip.protected.blob.sha256).exists) {
        missing.add(clip.protected.blob.sha256);
      }
    }
  }
  return [...missing];
}

/**
 * One inbound blob, streamed to a `.part` file in the link
 * cache and digest-verified before it is placed. A blob
 * that fails verification is deleted, never placed — the
 * record it belongs to stays metadata-only/sealed and a
 * later round can ask again.
 */
export class BlobReceiver {
  private readonly part: File;
  private readonly hash = createSha256();
  private writer: ReturnType<File['open']> | null = null;
  private received = 0;
  private finished = false;

  constructor(
    readonly blobHash: string,
    private readonly expectedSize: number | null,
  ) {
    this.part = new File(blobCacheDir(), `${blobHash}.part`);
    this.part.create({ overwrite: true });
    this.writer = this.part.open(FileMode.WriteOnly);
  }

  async write(chunk: Uint8Array, offset: number): Promise<void> {
    if (this.finished || !this.writer) throw new Error('Blob already finished.');
    if (offset !== this.received) {
      throw new Error('Blob chunk out of order.');
    }
    this.hash.update(chunk);
    this.received += chunk.length;
    await this.writer.writeBytes(chunk);
  }

  /** Verify and place. Returns true when the blob is now
   *  usable: open images copied to their content-addressed
   *  home, Protected ciphertext kept in the link cache for
   *  materialization. */
  async finish(): Promise<boolean> {
    if (this.finished) return false;
    this.finished = true;
    this.writer?.close();
    this.writer = null;
    const ok =
      this.hash.digestHex() === this.blobHash &&
      (this.expectedSize === null || this.received === this.expectedSize);
    if (!ok) {
      try {
        this.part.delete();
      } catch {
        // The cache sweep will reclaim it.
      }
      return false;
    }
    const cacheFile = cachedBlobFile(this.blobHash);
    if (cacheFile.exists) this.part.delete();
    else this.part.move(cacheFile);
    await placeOpenImageBlob(this.blobHash, cacheFile);
    return true;
  }

  abort(): void {
    if (this.finished) return;
    this.finished = true;
    try {
      this.writer?.close();
    } catch {
      // Already closed.
    }
    this.writer = null;
    try {
      if (this.part.exists) this.part.delete();
    } catch {
      // The cache sweep will reclaim it.
    }
  }
}

/** If a received blob is an open image's bytes, copy it to
 *  the image's content-addressed home (the cache copy stays
 *  too, so this device can re-serve it to another peer). */
async function placeOpenImageBlob(hash: string, cacheFile: File): Promise<void> {
  const rows = await listAllLinkRows();
  for (const { clip, room } of rows) {
    if (room !== null || isVideoClip(clip) || isDocumentClip(clip)) continue;
    if (clip.image?.sha256 !== hash) continue;
    const ext = clip.image.file.split('.').pop()?.toLowerCase() ?? 'png';
    const dest = localImageFile(hash, ext);
    if (!dest.exists) {
      new Directory(Paths.document, 'clipkeep-images').create({
        idempotent: true,
        intermediates: true,
      });
      cacheFile.copy(dest);
    }
  }
}

/**
 * The BlobTransfer materialization reads through after a
 * link round: ciphertext comes from the link cache (where
 * received blobs landed), never the network. Rows whose
 * blob is not cached fail materialization and stay sealed,
 * exactly as a cloud materialization with a missing object
 * behaves; the vault-unlock path can still fetch from the
 * cloud when signed in.
 */
export function linkBlobTransfer(): BlobTransfer {
  return {
    async upload(sha256HexValue, _ext, bytes) {
      const file = cachedBlobFile(sha256HexValue);
      if (!file.exists) {
        file.create({ overwrite: true });
        file.write(bytes);
      }
    },
    async download(sha256HexValue) {
      const file = cachedBlobFile(sha256HexValue);
      return file.exists ? file.bytes() : null;
    },
    async mediaBlobSupported() {
      return true;
    },
    async blobExists(sha256HexValue) {
      return cachedBlobFile(sha256HexValue).exists;
    },
    async uploadFile(sha256HexValue, _ext, file) {
      const dest = cachedBlobFile(sha256HexValue);
      if (!dest.exists) file.copy(dest);
    },
    async downloadFile(sha256HexValue, _ext, dest) {
      const file = cachedBlobFile(sha256HexValue);
      if (!file.exists) return false;
      if (dest.exists) dest.delete();
      file.copy(dest);
      return true;
    },
  };
}

/** SHA-256 hex of in-memory bytes, for callers that already
 *  hold them (re-exported so the engine has one import). */
export function blobHashOf(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}
