import { API_BASE } from './config';
import {
  applyPullPage,
  applyWireRoom,
  getLastRev,
  getSyncEnabled,
  getWifiOnlySync,
  listPendingProtectedPush,
  listPendingPush,
  markPushed,
  markPushRejected,
} from './db';
import { currentConnection } from './network';
import {
  adoptVaultParamsFromStore,
  sealPendingRow,
  type BlobTransfer,
} from './protected-sync';
import type { ClipRecord, PullPage, StoredClip } from './types';
import { getStoredVaultKey, getVaultParams } from './vault-store';

/**
 * The sync API client. Every call carries the access token as a
 * Bearer header (the API's authorizer accepts this client's
 * tokens); a 401 triggers exactly one refresh + retry via the
 * session's token provider.
 */

export interface TokenProvider {
  /** A currently-valid access token, refreshing if needed. Throws
   *  AuthError when the session is dead. */
  getAccessToken: () => Promise<string>;
  /** Force a refresh after a 401 and return the new access token. */
  refreshAccessToken: () => Promise<string>;
}

async function authedFetch(
  path: string,
  init: RequestInit,
  tokens: TokenProvider,
): Promise<Response> {
  const withToken = async (token: string): Promise<Response> =>
    fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });

  let res = await withToken(await tokens.getAccessToken());
  if (res.status === 401) {
    res = await withToken(await tokens.refreshAccessToken());
  }
  return res;
}

async function pullPage(sinceRev: number, tokens: TokenProvider): Promise<PullPage> {
  const res = await authedFetch(`/sync/pull?sinceRev=${sinceRev}`, { method: 'GET' }, tokens);
  if (!res.ok) {
    throw new Error(`Pull failed (${res.status}).`);
  }
  return (await res.json()) as PullPage;
}

/** Pull every page since the stored watermark, applying each page
 *  before advancing. Returns how many records changed. With the
 *  Sync master toggle off this is a no-op — nothing moves in
 *  either direction until the user turns sync back on. */
export async function pullAll(tokens: TokenProvider): Promise<number> {
  if (!(await getSyncEnabled())) return 0;
  let sinceRev = await getLastRev();
  let changed = 0;
  for (;;) {
    const page = await pullPage(sinceRev, tokens);
    await applyPullPage(page.items, page.nextSinceRev);
    changed += page.items.length;
    sinceRev = page.nextSinceRev;
    if (!page.hasMore) break;
  }
  // Protected records arrive sealed and stay sealed (decryption
  // waits for the vault), but their envelopes carry the vault's
  // salt + iterations — a device that hasn't set up its vault
  // adopts them here, so its passphrase prompt can derive the
  // key. Fail-soft: adoption never fails a pull.
  try {
    await adoptVaultParamsFromStore();
  } catch {
    // The next pull retries it.
  }
  return changed;
}

export interface PresignDownload {
  exists: boolean;
  downloadUrl?: string;
}

/** Mint a presigned GET for an image's bytes (content-addressed by
 *  sha256). A missing object is exists:false — the clip renders
 *  from its metadata. */
export async function presignDownload(
  sha256: string,
  ext: string,
  tokens: TokenProvider,
): Promise<PresignDownload> {
  const res = await authedFetch(
    '/uploads/presign',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256, ext, action: 'download' }),
    },
    tokens,
  );
  if (!res.ok) {
    throw new Error(`Presign failed (${res.status}).`);
  }
  return (await res.json()) as PresignDownload;
}

/** File extension for an image record's original filename. */
export function imageExt(file: string): string {
  const dot = file.lastIndexOf('.');
  return dot >= 0 ? file.slice(dot + 1).toLowerCase() : '';
}

// MARK: - Slice 2: push

interface PushResultItem {
  id: string;
  rev: number;
  applied: boolean;
  current?: StoredClip;
  error?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  tiff: 'image/tiff',
};

interface PresignUpload {
  exists: boolean;
  uploadUrl?: string;
}

async function presignUpload(
  sha256: string,
  ext: string,
  tokens: TokenProvider,
): Promise<PresignUpload> {
  const res = await authedFetch(
    '/uploads/presign',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256, ext, action: 'upload' }),
    },
    tokens,
  );
  if (!res.ok) {
    throw new Error(`Presign failed (${res.status}).`);
  }
  return (await res.json()) as PresignUpload;
}

/** Upload one image's bytes unless the server already has them
 *  (content-addressed: an existing object is never re-sent). The
 *  Content-Type must match the server's own derivation for the
 *  extension — it is part of the signed URL. */
async function ensureImageUploaded(clip: StoredClip, tokens: TokenProvider): Promise<void> {
  if (!clip.image) return;
  const ext = imageExt(clip.image.file) || 'png';
  const presign = await presignUpload(clip.image.sha256, ext, tokens);
  if (presign.exists || !presign.uploadUrl) return;
  const { localImageFile } = await import('./capture');
  const file = localImageFile(clip.image.sha256, ext);
  if (!file.exists) {
    throw new Error('Image bytes are missing on this device.');
  }
  const bytes = await file.bytes();
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const res = await fetch(presign.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream' },
    body: buffer,
  });
  if (!res.ok) {
    throw new Error(`Image upload failed (${res.status}).`);
  }
}

export interface PushSummary {
  pushed: number;
  failed: number;
  /** Image clips held back by the Wi-Fi-only gate: not failed,
   *  still dirty, pushed by a later pass on Wi-Fi. */
  deferred: number;
}

export interface PushOptions {
  /** An explicit Sync now tap: overrides the Wi-Fi-only gate
   *  (the user is standing there asking for the bytes to move). */
  force?: boolean;
}

/** Push every locally-created clip the server hasn't accepted:
 *  image bytes first (presigned), then the records in one batch.
 *  Per-item outcomes are applied back to the store — an LWW loss
 *  adopts the server's version; a rejected record stops retrying. */
export async function pushPending(
  tokens: TokenProvider,
  options?: PushOptions,
): Promise<PushSummary> {
  // The Sync master toggle gates the whole pass: with sync off,
  // local changes keep queueing (dirty=1) and nothing is sent.
  if (!(await getSyncEnabled())) return { pushed: 0, failed: 0, deferred: 0 };
  // Repair pre-fix image digests first — a migrated clip must
  // be picked up by this same pass. Fail-soft: migration must
  // never block the push itself.
  try {
    const { migrateLegacyImageDigests } = await import('./capture');
    await migrateLegacyImageDigests();
  } catch {
    // The un-migrated clips fail this pass as before.
  }
  const pending = await listPendingPush();

  // The Wi-Fi-only gate (Settings → Sync), scoped the way the
  // mockup words it — "wait for Wi-Fi before uploading images":
  // on a positively-cellular connection, image clips defer
  // (record and bytes wait together, still dirty, NOT counted
  // as failures) while text and tombstones push as usual. An
  // unreadable connection never gates.
  const deferImages =
    !options?.force && (await getWifiOnlySync()) && (await currentConnection()) === 'cellular';

  const uploadable: StoredClip[] = [];
  let failed = 0;
  let deferred = 0;
  for (const clip of pending) {
    if (clip.deleted) {
      // A tombstone carries no bytes — never upload on its behalf.
      uploadable.push(clip);
      continue;
    }
    if (deferImages && clip.image) {
      deferred += 1;
      continue;
    }
    try {
      await ensureImageUploaded(clip, tokens);
      uploadable.push(clip);
    } catch {
      failed += 1;
    }
  }
  let pushed = 0;
  if (uploadable.length > 0) {
    const records: ClipRecord[] = uploadable.map(({ rev: _rev, serverUpdatedAt: _srv, ...rest }) => rest);
    const res = await authedFetch(
      '/sync/push',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clips: records }),
      },
      tokens,
    );
    if (!res.ok) {
      throw new Error(`Push failed (${res.status}).`);
    }
    const body = (await res.json()) as { results: PushResultItem[] };
    for (const result of body.results) {
      if (result.applied) {
        await markPushed(result.id, result.rev);
        pushed += 1;
      } else if (result.error) {
        await markPushRejected(result.id);
        failed += 1;
      } else if (result.current) {
        await markPushed(result.id, result.current.rev, result.current);
        pushed += 1;
      } else {
        failed += 1;
      }
    }
  }

  // The Protected pass: room rows travel ENCRYPTED or not at
  // all. Without a vault key on this device they defer (still
  // dirty, not failures) — the plaintext path above never sees
  // them, and there is no plaintext fallback.
  const prot = await pushProtected(tokens, options, deferImages);
  return {
    pushed: pushed + prot.pushed,
    failed: failed + prot.failed,
    deferred: deferred + prot.deferred,
  };
}

/** The blob transfer the protected pass seals through: the
 *  same presign route ordinary images use, addressed by the
 *  CIPHERTEXT digest — the route and the bucket only ever see
 *  ciphertext for a protected clip. */
function protectedBlobTransfer(tokens: TokenProvider): BlobTransfer {
  return {
    async upload(sha256Hex, ext, bytes) {
      const presign = await presignUpload(sha256Hex, ext, tokens);
      if (presign.exists || !presign.uploadUrl) return;
      const buffer = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      const res = await fetch(presign.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream' },
        body: buffer,
      });
      if (!res.ok) throw new Error(`Protected image upload failed (${res.status}).`);
    },
    async download(sha256Hex, ext) {
      const presign = await presignDownload(sha256Hex, ext, tokens);
      if (!presign.exists || !presign.downloadUrl) return null;
      const res = await fetch(presign.downloadUrl);
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/** Push the Protected-room rows: seal each into its wire form
 *  (or pass a sealed row / tombstone through), then one batch.
 *  Mirrors the plain pass's outcome handling, plus the room
 *  column follows an LWW winner's envelope. */
async function pushProtected(
  tokens: TokenProvider,
  options: PushOptions | undefined,
  deferImages: boolean,
): Promise<PushSummary> {
  const rows = await listPendingProtectedPush();
  if (rows.length === 0) return { pushed: 0, failed: 0, deferred: 0 };
  const key = await getStoredVaultKey();
  const params = await getVaultParams();
  const transfer = protectedBlobTransfer(tokens);
  const records: ClipRecord[] = [];
  let failed = 0;
  let deferred = 0;
  for (const { clip, room } of rows) {
    if (deferImages && !clip.deleted && clip.kind === 'image') {
      deferred += 1;
      continue;
    }
    try {
      const outcome = await sealPendingRow(clip, room, key, params, transfer);
      if (outcome.kind === 'defer') {
        deferred += 1;
      } else {
        const { rev: _rev, serverUpdatedAt: _srv, ...rest } = outcome.record;
        records.push(rest);
      }
    } catch {
      failed += 1;
    }
  }
  if (records.length === 0) return { pushed: 0, failed, deferred };
  const res = await authedFetch(
    '/sync/push',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clips: records }),
    },
    tokens,
  );
  if (!res.ok) {
    throw new Error(`Push failed (${res.status}).`);
  }
  const body = (await res.json()) as { results: PushResultItem[] };
  let pushed = 0;
  for (const result of body.results) {
    if (result.applied) {
      await markPushed(result.id, result.rev);
      pushed += 1;
    } else if (result.error) {
      await markPushRejected(result.id);
      failed += 1;
    } else if (result.current) {
      await markPushed(result.id, result.current.rev, result.current);
      await applyWireRoom(result.id, result.current.protected?.room ?? null);
      pushed += 1;
    } else {
      failed += 1;
    }
  }
  return { pushed, failed, deferred };
}

// MARK: - Account

/** Delete the account and its entire cloud library (the
 *  backend's DELETE /account). Irreversible: the caller is
 *  responsible for the double confirmation, and for ending
 *  the local session once this resolves. A failure throws and
 *  leaves the account — and the session — untouched. */
export async function deleteAccount(tokens: TokenProvider): Promise<void> {
  const res = await authedFetch('/account', { method: 'DELETE' }, tokens);
  if (!res.ok) {
    throw new Error(`Delete account failed (${res.status}).`);
  }
}
