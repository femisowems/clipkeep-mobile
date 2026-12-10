import { localImageFile } from './capture';
import {
  listAllRoomRows,
  rewriteClipPayload,
  type ClipRoom,
} from './db';
import {
  base64ToBytes,
  bytesToBase64,
  openBlob,
  openContent,
  sealBlob,
  sealContent,
  sha256Hex,
} from './protected-crypto';
import type { ProtectedContent, ProtectedEnvelope, StoredClip } from './types';
import { adoptVaultParams, type VaultParams } from './vault-store';

/**
 * The Protected rooms' sync transforms (Dec 10, 2026): how a
 * room row becomes a wire record and back. The rules:
 *
 * - A protected record's content keys NEVER appear on the
 *   wire. Everything content-bearing is inside the envelope's
 *   ciphertext; the backend stores ciphertext only.
 * - A protected tombstone carries no envelope and no content
 *   — a delete is a delete, and scrubbing is total.
 * - A row whose payload is still sealed (pulled, not yet
 *   materialized) pushes back exactly as it arrived.
 * - Image bytes travel sealed, addressed by the ciphertext's
 *   sha256, through the same presign route ordinary images
 *   use — the route never sees a plaintext digest for a
 *   protected clip.
 * - Materialization happens at vault unlock: sealed payloads
 *   are opened with the stored key and rewritten as ordinary
 *   local payloads (the room column keeps them out of the
 *   open library). Until then they sit sealed — held,
 *   unreadable, and never rendered.
 */

export interface BlobTransfer {
  /** Upload bytes under their ciphertext address unless the
   *  server already has that object. */
  upload: (sha256Hex: string, ext: string, bytes: Uint8Array) => Promise<void>;
  /** Download the object at a ciphertext address, or null
   *  when it isn't there. */
  download: (sha256Hex: string, ext: string) => Promise<Uint8Array | null>;
}

export type SealOutcome =
  | { kind: 'record'; record: StoredClip }
  /** No vault key on this device (or parameters missing):
   *  the row waits, still dirty — never a failure, never
   *  plaintext. */
  | { kind: 'defer' };

/** Turn one pending room row into its wire record. */
export async function sealPendingRow(
  clip: StoredClip,
  room: ClipRoom,
  key: Uint8Array | null,
  params: VaultParams | null,
  transfer: BlobTransfer,
): Promise<SealOutcome> {
  if (clip.deleted) {
    // A protected tombstone: content-free, envelope-free.
    const { text: _t, linkTitle: _lt, image: _im, ocrText: _o, file: _f, protected: _p, ...rest } =
      clip;
    return { kind: 'record', record: { ...rest, board: null } };
  }
  if (clip.protected) {
    // Still sealed — it rides as it arrived.
    return { kind: 'record', record: clip };
  }
  if (!key || !params) return { kind: 'defer' };

  const content: ProtectedContent = {};
  if (clip.text !== undefined) content.text = clip.text;
  if (clip.linkTitle !== undefined) content.linkTitle = clip.linkTitle;
  if (clip.ocrText !== undefined) content.ocrText = clip.ocrText;
  if (clip.file !== undefined) {
    // File clips sync metadata only — the same posture as the
    // open library (no file-byte route exists for any client).
    // The name/size are content, so they seal like everything
    // else; bytesSynced stays false, truthfully.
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

/** Open every sealed room row with the vault key, rewriting
 *  payloads to their plaintext local form (room column
 *  untouched). Image bytes are fetched by their ciphertext
 *  address, opened, verified against the plaintext digest in
 *  the content, and stored under that digest — the same
 *  content address the open library uses. Rows that fail
 *  (wrong key, missing blob) stay sealed and count as failed.
 *  Returns how many rows materialized / failed. */
export async function materializeProtectedClips(
  key: Uint8Array,
  transfer: BlobTransfer,
): Promise<{ materialized: number; failed: number }> {
  const rows = await listAllRoomRows();
  let materialized = 0;
  let failed = 0;
  for (const { clip } of rows) {
    const envelope = clip.protected;
    if (!envelope) continue;
    try {
      const content = openContent(key, envelope);
      if (content.image && envelope.blob) {
        const ext = envelope.blob.ext;
        const local = localImageFile(content.image.sha256, ext);
        if (!local.exists) {
          const ciphertext = await transfer.download(envelope.blob.sha256, ext);
          if (!ciphertext) throw new Error('Protected image bytes are not in the cloud.');
          const bytes = openBlob(key, base64ToBytes(envelope.blob.nonce), ciphertext);
          if (sha256Hex(bytes) !== content.image.sha256) {
            throw new Error('Protected image failed its integrity check.');
          }
          const { Directory, Paths } = await import('expo-file-system');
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
  return { materialized, failed };
}

/** Whether the key opens any sealed row in the store — the
 *  passphrase check for a device whose vault arrived by sync
 *  (no local check value yet). */
export async function verifyKeyAgainstStore(key: Uint8Array): Promise<boolean> {
  const rows = await listAllRoomRows();
  for (const { clip } of rows) {
    if (!clip.protected) continue;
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
    if (!clip.protected) continue;
    await adoptVaultParams(base64ToBytes(clip.protected.kdfSalt), clip.protected.iter);
    return;
  }
}
