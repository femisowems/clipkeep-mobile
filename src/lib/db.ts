import { randomUUID } from 'expo-crypto';
import * as SQLite from 'expo-sqlite';

import { deleteLocalDocumentFile } from './document';
import { recordHash, recordWins } from './link/protocol';
import {
  isDocumentClip,
  isLocalOnlyClip,
  isVideoClip,
  type ClipRecord,
  type LocalClip,
  type StoredClip,
} from './types';
import { deleteLocalVideoFile } from './video';

/**
 * The local clip store (expo-sqlite). Clips live as one row per
 * record: extracted columns for filtering/sorting plus the full
 * wire record as JSON in `payload`. The pull watermark lives in
 * `meta` and is only advanced after a page is fully applied —
 * the same discipline the Mac's sync engine uses.
 */

/** Meta keys for the Settings device preferences. They are
 *  declared up here because the sign-out wipe (below) must
 *  preserve them alongside the snippet memory: preferences
 *  are this phone's choices, not account data. */
export const PREF_SYNC_ENABLED_KEY = 'prefSyncEnabled';
export const PREF_WIFI_ONLY_KEY = 'prefWifiOnly';
export const PREF_SKIP_DUPLICATES_KEY = 'prefSkipDuplicates';
export const PREF_SECRETS_LOCAL_ONLY_KEY = 'prefSecretsLocalOnly';
export const PREF_EXCLUDE_CREDENTIALS_KEY = 'prefExcludeCredentials';
export const PREF_HISTORY_LIMIT_KEY = 'prefHistoryLimit';
/** The swipe-to-arm hint under the capture button retires
 *  after the first successful arm (Variation D, Dec 10,
 *  2026); the chevrons on the button itself stay. */
export const PREF_SWIPE_PRIVATE_HINT_SEEN_KEY = 'prefSwipePrivateHintSeen';
/** The Protected edge-tab nudge retires after the drawer is
 *  first opened (Variation B, Dec 10, 2026); the tab itself
 *  stays as the standing affordance. */
export const PREF_PROTECTED_DRAWER_HINT_SEEN_KEY = 'prefProtectedDrawerHintSeen';
/** Default unlock for the Protected rooms gate (Dec 10,
 *  2026, at Femi's request): 'fingerprint' auto-prompts
 *  biometrics when the locked gate is presented; 'pin'
 *  reveals the PIN entry by default. Either way the other
 *  method stays reachable. Defaults to fingerprint. */
export const PREF_DEFAULT_UNLOCK_KEY = 'prefDefaultUnlock';
/** Set once the user picks a default unlock in Settings
 *  (or the fingerprint-default migration below has run).
 *  A stored 'pin' WITHOUT this marker predates it — it may
 *  be a forced choice from when biometrics were unavailable
 *  in the installed binary, so it does not count as an
 *  explicit preference (Session 14, step 15). */
export const PREF_DEFAULT_UNLOCK_EXPLICIT_KEY = 'prefDefaultUnlockExplicit';
export type DefaultUnlock = 'fingerprint' | 'pin';
/** How the Protected rooms are reached from the Gallery
 *  (Variation A + Settings choice, Dec 10, 2026): the slim
 *  strip, the edge tab, both (the default), or neither.
 *  'none' never strands the rooms — Settings → Privacy
 *  keeps an always-available Open Protected row. */
export const PREF_PROTECTED_ACCESS_KEY = 'prefProtectedAccess';
export type ProtectedAccess = 'both' | 'strip' | 'edge' | 'none';
/** Which Protected rooms exist on this device (Settings →
 *  Privacy → Protected rooms, Dec 10, 2026, at Femi's
 *  request): both (the default), Private only, Sensitive
 *  only, or none. A disabled room is hidden everywhere and
 *  takes no new clips; its existing clips stay stored,
 *  sealed and synced, untouched, and re-enabling the room
 *  brings them back exactly as they were. Device-local,
 *  preserved by the sign-out wipe like the other privacy
 *  preferences. */
export const PREF_PROTECTED_ROOMS_KEY = 'prefProtectedRooms';
export type ProtectedRooms = 'both' | 'private' | 'sensitive' | 'none';
/** The edge tab's vertical position as a fraction of the
 *  window height (its top edge), dragged up/down along the
 *  right edge and persisted across launches. */
export const PREF_EDGE_TAB_POSITION_KEY = 'prefEdgeTabPosition';
export const EDGE_TAB_DEFAULT_POSITION = 0.38;
/** Summary-card style on the Gallery (Dec 10, 2026, at
 *  Femi's request): 'coloured' is the shipped solid-fill
 *  cards; 'transparent' drops the fill and carries the
 *  card colour in the count and border instead. */
export const PREF_SUMMARY_CARD_STYLE_KEY = 'prefSummaryCardStyle';
export type SummaryCardStyle = 'coloured' | 'transparent';

/** The Protected rooms (Dec 10, 2026): a clip's room is a
 *  store column, never a payload field — the same discipline
 *  the secret flag established. 'sensitive' is the room for
 *  auto-detected text secrets; 'private' is the room for
 *  user-marked media and files. Room rows are excluded from
 *  the open Gallery, its boards and its counts: they render
 *  only inside their room, behind the vault gate. */
export type ClipRoom = 'sensitive' | 'private';

/** The vault's meta keys: the KDF salt and iteration count,
 *  and the derived key's check hash. Device-local like the
 *  preferences — the sign-out wipe preserves them, because
 *  the vault is this device's copy of the key, not account
 *  data. The key itself lives in SecureStore. */
export const VAULT_SALT_KEY = 'vaultSalt';
export const VAULT_ITER_KEY = 'vaultIter';
export const VAULT_CHECK_KEY = 'vaultCheck';
/** PIN attempt throttling: consecutive failures and the
 *  lockout deadline (epoch ms). Preserved across sign-out
 *  like the rest of the vault's device-local state, so
 *  signing out is not a throttle reset. */
export const VAULT_PIN_FAILURES_KEY = 'vaultPinFailures';
export const VAULT_PIN_LOCKED_UNTIL_KEY = 'vaultPinLockedUntil';
/** Device linking (Dec 16, 2026): the pinned peers and the
 *  local-change counter the link engine polls for live push.
 *  Device-local like the vault state — the sign-out wipe
 *  preserves them, because a link is between devices, not
 *  between accounts. The link identity's secret key lives
 *  in SecureStore, never in this table. */
export const LINK_PEERS_KEY = 'linkPeers';
export const LINK_CHANGE_COUNTER_KEY = 'linkChangeCounter';

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

function db(): Promise<SQLite.SQLiteDatabase> {
  dbPromise ??= (async () => {
    const database = await SQLite.openDatabaseAsync('clipkeep.db');
    await database.execAsync(`
      CREATE TABLE IF NOT EXISTS clips (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL,
        board TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        createdAt REAL NOT NULL,
        rev INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_clips_board ON clips (board);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `);
    // Slice 2 migration: locally-created rows awaiting push carry
    // dirty=1. (ALTER fails when the column already exists.)
    try {
      await database.execAsync('ALTER TABLE clips ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Column already present.
    }
    // Settings/Privacy migration: a row flagged secret=1 was
    // detected as sensitive at capture. It lives only in this
    // column — never in the payload — so it can never ride the
    // wire format, and the push queries filter it out.
    try {
      await database.execAsync('ALTER TABLE clips ADD COLUMN secret INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Column already present.
    }
    // Protected rooms migration: the room column supersedes
    // the secret flag. Rows the detector marked secret are
    // Sensitive-room rows now (the UPDATE is idempotent, so
    // running it on every launch is harmless); the secret
    // column itself stays as the pre-rooms record of the flag.
    try {
      await database.execAsync('ALTER TABLE clips ADD COLUMN room TEXT');
    } catch {
      // Column already present.
    }
    await database.execAsync(
      "UPDATE clips SET room = 'sensitive' WHERE secret = 1 AND room IS NULL",
    );
    // Private-media sync migration (Dec 10, 2026): Private
    // video/document rows were phone-only and never pushed,
    // so they sit at rev 0. Marking them dirty lets the
    // encrypted push path pick them up — existing Private
    // media begins syncing with no data loss and no user
    // action. The rev = 0 guard makes this idempotent: once
    // a clip has synced it is never re-dirtied by a launch.
    // (A row whose push was rejected returns to rev 0 /
    // dirty 0 and is retried on the next launch — the
    // honest retry, not a silent drop.)
    await database.execAsync(
      "UPDATE clips SET dirty = 1 WHERE room = 'private' AND kind IN ('video', 'document') AND deleted = 0 AND rev = 0",
    );
    return database;
  })();
  return dbPromise;
}

export async function getLastRev(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    'lastRev',
  );
  const parsed = row ? Number.parseInt(row.value, 10) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

async function setMeta(key: string, value: string): Promise<void> {
  const database = await db();
  await database.runAsync(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );
}

/** Generic meta access for the vault (its salt + key check
 *  live beside the pull watermark; the derived key itself is
 *  in SecureStore, never in this table). */
export async function getMetaValue(key: string): Promise<string | null> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    key,
  );
  return row?.value ?? null;
}

export async function setMetaValue(key: string, value: string): Promise<void> {
  await setMeta(key, value);
}

/** The link engine's live-push signal: bumped whenever the
 *  local library changes in a way a linked peer should hear
 *  about (capture, mutation, cloud pull). Applying records
 *  received over the link does NOT bump it — that change
 *  came from the peer, and bumping would echo rounds. */
export async function getLinkChangeCounter(): Promise<number> {
  const raw = await getMetaValue(LINK_CHANGE_COUNTER_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

async function bumpLinkChangeCounter(): Promise<void> {
  const next = (await getLinkChangeCounter()) + 1;
  await setMeta(LINK_CHANGE_COUNTER_KEY, String(next));
}

/** Whether any device is pinned for linking. A delete of a
 *  never-cloud-synced clip normally drops the row outright;
 *  with a linked peer the row must stay as a tombstone, or
 *  the peer — which may already hold the clip from the
 *  link — would send it straight back. */
async function hasLinkedPeers(): Promise<boolean> {
  const raw = await getMetaValue(LINK_PEERS_KEY);
  if (!raw) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

/** Apply one pull page: upsert every row (tombstones included),
 *  then advance the watermark to the page's last rev. A record
 *  carrying a `protected` envelope lands in its room (the
 *  column is set from the envelope) with its payload stored
 *  SEALED, exactly as it arrived — decryption waits for the
 *  vault. A record arriving without an envelope for a row
 *  that sits in a room (unprotected on another device) clears
 *  the room: membership is part of the record's truth. */
export async function applyPullPage(items: StoredClip[], nextSinceRev: number): Promise<void> {
  const database = await db();
  // A tombstone for a clip whose bytes live on this phone
  // (a materialized Private video/document) deletes the
  // local file with the row's content — the delete already
  // happened on another device; keeping the bytes would
  // strand private media the user deleted. (The sealed
  // cloud object is not garbage-collected by a tombstone;
  // that is the backend's posture, stated in the UI copy.)
  const skipIds = new Set<string>();
  for (const clip of items) {
    if (!clip.deleted) continue;
    try {
      const rows = await database.getAllAsync<{ payload: string; room: string | null }>(
        'SELECT payload, room FROM clips WHERE id = ?',
        clip.id,
      );
      if (rows.length === 0) continue;
      const existing = JSON.parse(rows[0].payload) as LocalClip;
      // Our own unprotect tombstone coming back on the pull:
      // the clip lives on here as an open phone-only
      // video/document at (or past) the tombstone's rev, so
      // the tombstone must not delete the local copy. A
      // NEWER tombstone (a real delete from another device)
      // still applies below.
      if (
        (isVideoClip(existing) || isDocumentClip(existing)) &&
        !existing.deleted &&
        rows[0].room === null &&
        existing.rev >= clip.rev
      ) {
        skipIds.add(clip.id);
        continue;
      }
      if (isVideoClip(existing)) deleteLocalVideoFile(existing.video.file);
      if (isDocumentClip(existing)) deleteLocalDocumentFile(existing.document.file);
    } catch {
      // Fail-soft: applying the page matters more.
    }
  }
  await database.withTransactionAsync(async () => {
    for (const clip of items) {
      if (skipIds.has(clip.id)) continue;
      await database.runAsync(
        `INSERT INTO clips (id, kind, board, pinned, deleted, createdAt, rev, payload, room, secret)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind, board = excluded.board, pinned = excluded.pinned,
           deleted = excluded.deleted, createdAt = excluded.createdAt,
           rev = excluded.rev, payload = excluded.payload,
           room = excluded.room, secret = excluded.secret`,
        clip.id,
        clip.kind,
        clip.board,
        clip.pinned ? 1 : 0,
        clip.deleted ? 1 : 0,
        clip.createdAt,
        clip.rev,
        JSON.stringify(clip),
        clip.protected?.room ?? null,
        clip.protected?.room === 'sensitive' ? 1 : 0,
      );
    }
  });
  await setMeta('lastRev', String(nextSinceRev));
  if (items.length > 0) await bumpLinkChangeCounter();
}

interface PayloadRow {
  payload: string;
}

/** All live clips, pinned first, newest first — the gallery
 *  order. Phone-only video clips ride along: the store holds
 *  them in the same table, in their own payload shape.
 *  Protected-room rows are NOT here: a room clip renders only
 *  inside its room, behind the vault gate — the open grid,
 *  search and counts all read through this exclusion. */
export async function listClips(): Promise<LocalClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE deleted = 0 AND room IS NULL ORDER BY pinned DESC, createdAt DESC',
  );
  return rows.map((row) => JSON.parse(row.payload) as LocalClip);
}

/** One room's live clips, newest first — the room interiors'
 *  list. Includes sealed rows (payloads still in their wire
 *  form, envelope intact): the rooms render those masked and
 *  materialize them through the vault, never in the open. */
export async function listRoomClips(room: ClipRoom): Promise<LocalClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE deleted = 0 AND room = ? ORDER BY createdAt DESC',
    room,
  );
  return rows.map((row) => JSON.parse(row.payload) as LocalClip);
}

/** A room's live-clip count, for the Protected band (counts
 *  are visible while locked — content never is). */
export async function countRoomClips(room: ClipRoom): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE deleted = 0 AND room = ?',
    room,
  );
  return row?.n ?? 0;
}

/** The room a clip lives in, or null for the open library. */
export async function getClipRoom(id: string): Promise<ClipRoom | null> {
  const database = await db();
  const row = await database.getFirstAsync<{ room: string | null }>(
    'SELECT room FROM clips WHERE id = ?',
    id,
  );
  return row?.room === 'sensitive' || row?.room === 'private' ? row.room : null;
}

export interface BoardCount {
  name: string;
  count: number;
}

/** Boards with live-clip counts, alphabetical — boards are names on
 *  records, there is no separate board list on the wire. Room
 *  rows don't count: a protected clip is not on an open board. */
export async function listBoards(): Promise<BoardCount[]> {
  const database = await db();
  const rows = await database.getAllAsync<{ board: string; n: number }>(
    'SELECT board, COUNT(*) AS n FROM clips WHERE deleted = 0 AND room IS NULL AND board IS NOT NULL GROUP BY board ORDER BY board ASC',
  );
  return rows.map((row) => ({ name: row.board, count: row.n }));
}

export async function countClips(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE deleted = 0 AND room IS NULL',
  );
  return row?.n ?? 0;
}

export async function countPinned(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE deleted = 0 AND room IS NULL AND pinned = 1',
  );
  return row?.n ?? 0;
}

/** Drop the synced library (sign-out). The next sign-in re-pulls
 *  from rev 0, so the clips and the pull watermark go — but the
 *  device-local data is NOT account data: the snippet memory
 *  (the remembered fill-in answers and the {myName} profile
 *  name) and the Settings preferences are this phone's own,
 *  kept by design, and survive sign-out. */
export async function wipeLocalStore(): Promise<void> {
  const database = await db();
  // Video bytes live outside the database — the wipe drops
  // the whole library, so the files go with their rows, or
  // they would sit orphaned in the videos directory forever.
  try {
    const localRows = await database.getAllAsync<PayloadRow>(
      "SELECT payload FROM clips WHERE kind IN ('video', 'document')",
    );
    for (const row of localRows) {
      const clip = JSON.parse(row.payload) as LocalClip;
      if (isVideoClip(clip)) deleteLocalVideoFile(clip.video.file);
      if (isDocumentClip(clip)) deleteLocalDocumentFile(clip.document.file);
    }
  } catch {
    // Fail-soft: the wipe itself must still happen.
  }
  // Sweep the media directories themselves: a sealed Private
  // row (kind 'file' on the wire) can have materialized
  // bytes on disk that no video/document row names, and
  // sign-out drops the whole library either way.
  try {
    const { Directory, Paths } = await import('expo-file-system');
    for (const name of ['clipkeep-videos', 'clipkeep-files', 'clipkeep-link-blobs']) {
      const dir = new Directory(Paths.document, name);
      if (!dir.exists) continue;
      for (const entry of dir.list()) {
        try {
          entry.delete();
        } catch {
          // One stubborn file never blocks the wipe.
        }
      }
    }
  } catch {
    // Fail-soft, as above.
  }
  await database.execAsync(
    `DELETE FROM clips;
     DELETE FROM meta WHERE key NOT IN (
       '${SNIPPET_ANSWERS_KEY}', '${SNIPPET_NAME_KEY}',
       '${PREF_SYNC_ENABLED_KEY}', '${PREF_WIFI_ONLY_KEY}',
       '${PREF_SKIP_DUPLICATES_KEY}', '${PREF_SECRETS_LOCAL_ONLY_KEY}',
       '${PREF_EXCLUDE_CREDENTIALS_KEY}', '${PREF_HISTORY_LIMIT_KEY}',
       '${PREF_SWIPE_PRIVATE_HINT_SEEN_KEY}',
       '${PREF_PROTECTED_DRAWER_HINT_SEEN_KEY}',
       '${PREF_DEFAULT_UNLOCK_KEY}',
       '${PREF_DEFAULT_UNLOCK_EXPLICIT_KEY}',
       '${PREF_PROTECTED_ACCESS_KEY}', '${PREF_PROTECTED_ROOMS_KEY}',
       '${PREF_EDGE_TAB_POSITION_KEY}',
       '${PREF_SUMMARY_CARD_STYLE_KEY}',
       '${VAULT_SALT_KEY}', '${VAULT_ITER_KEY}', '${VAULT_CHECK_KEY}',
       '${VAULT_PIN_FAILURES_KEY}', '${VAULT_PIN_LOCKED_UNTIL_KEY}',
       '${LINK_PEERS_KEY}', '${LINK_CHANGE_COUNTER_KEY}'
     );`,
  );
}

// MARK: - Slice 2: local capture + push bookkeeping

/** Insert a clip created on this device. It starts at rev 0 with
 *  dirty=1 — the push pass assigns its server rev. A clip born
 *  into a Protected room carries its room from the first row:
 *  the room column is set (and the legacy secret flag with it
 *  for sensitive rows, so the pre-rooms record of the flag
 *  stays truthful). A video/document clip also starts dirty:
 *  in the open library the plaintext push query excludes its
 *  kind outright (phone-only), while in the Private room the
 *  encrypted push path seals it into a kind 'file' record
 *  with chunk-sealed bytes. */
export async function insertLocalClip(
  clip: LocalClip,
  options?: { secret?: boolean; room?: ClipRoom | null },
): Promise<void> {
  const database = await db();
  const room = options?.room ?? (options?.secret ? 'sensitive' : null);
  await database.runAsync(
    `INSERT INTO clips (id, kind, board, pinned, deleted, createdAt, rev, payload, dirty, secret, room)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?)`,
    clip.id,
    clip.kind,
    clip.board,
    clip.pinned ? 1 : 0,
    clip.deleted ? 1 : 0,
    clip.createdAt,
    JSON.stringify({ ...clip, rev: 0 }),
    room === 'sensitive' ? 1 : 0,
    room,
  );
  await bumpLinkChangeCounter();
}

/** Ids of the live clips in the Sensitive room. The room is a
 *  store column, not a record field, so the UI asks for the id
 *  set when it needs it. (Pre-rooms this was the secret badge
 *  set; sensitive clips live in their room now, not badged in
 *  the open grid.) */
export async function listSecretClipIds(): Promise<Set<string>> {
  const database = await db();
  const rows = await database.getAllAsync<{ id: string }>(
    "SELECT id FROM clips WHERE room = 'sensitive' AND deleted = 0",
  );
  return new Set(rows.map((row) => row.id));
}

/** Clips with changes the server has not accepted yet, oldest first
 *  (push order). Tombstones are included once the server knows the
 *  clip (rev > 0) — a delete of a never-pushed clip is dropped
 *  locally by mutateClip instead. Video and document rows
 *  are excluded by kind: they are phone-only and must never
 *  enter the sync stream, whatever their dirty flag says. Protected-room rows
 *  are excluded here too — NOT because they never sync (they
 *  sync fully, Femi's Dec 10 decision), but because they only
 *  ever travel ENCRYPTED: the encrypted push path lives in
 *  listPendingProtectedPush, and this plaintext path must never
 *  see a room row. */
export async function listPendingPush(): Promise<StoredClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    "SELECT payload FROM clips WHERE dirty = 1 AND secret = 0 AND room IS NULL AND kind NOT IN ('video', 'document') AND (deleted = 0 OR rev > 0) ORDER BY createdAt ASC",
  );
  return rows.map((row) => JSON.parse(row.payload) as StoredClip);
}

export async function countPendingPush(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM clips WHERE dirty = 1 AND secret = 0 AND room IS NULL AND kind NOT IN ('video', 'document') AND (deleted = 0 OR rev > 0)",
  );
  return row?.n ?? 0;
}

/** Protected-room rows awaiting push — the encrypted path's
 *  input, Private video/document rows included (they seal
 *  into kind 'file' records; the plaintext path above still
 *  excludes their kinds outright, so an open-grid video or
 *  document never syncs). Payloads come back exactly as
 *  stored: plaintext for locally-created/mutated rows (the
 *  push transform encrypts them), still-sealed wire form
 *  for pulled rows that picked up a local mutation (a
 *  delete — the transform passes those through as
 *  tombstones). Same tombstone rule as the plain path: a
 *  delete counts once the server knows the clip. */
export async function listPendingProtectedPush(): Promise<
  { clip: LocalClip; room: ClipRoom | null }[]
> {
  const database = await db();
  const rows = await database.getAllAsync<{ payload: string; room: string | null }>(
    // Room rows, plus one deliberate exception: a synced
    // Private video/document moved back to the open library
    // (room NULL, rev > 0, dirty). Open media never syncs,
    // so the wire truth for the move is a tombstone for the
    // sealed record — other devices drop their Private
    // copy, this phone keeps its open one.
    `SELECT payload, room FROM clips
     WHERE dirty = 1 AND (deleted = 0 OR rev > 0)
       AND (room IS NOT NULL
            OR (kind IN ('video', 'document') AND rev > 0 AND payload LIKE '%"unprotectPending":true%'))
     ORDER BY createdAt ASC`,
  );
  return rows.map((row) => ({
    clip: JSON.parse(row.payload) as LocalClip,
    room: row.room === 'private' || row.room === 'sensitive' ? row.room : null,
  }));
}

export async function countPendingProtectedPush(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM clips
     WHERE dirty = 1 AND (deleted = 0 OR rev > 0)
       AND (room IS NOT NULL
            OR (kind IN ('video', 'document') AND rev > 0 AND payload LIKE '%"unprotectPending":true%'))`,
  );
  return row?.n ?? 0;
}

/** Record a push outcome for one clip. When the server returned a
 *  winning stored version (LWW loss), adopt it wholesale. */
export async function markPushed(id: string, rev: number, current?: StoredClip): Promise<void> {
  const database = await db();
  if (current?.deleted) {
    // An LWW-winning tombstone deletes the local media bytes
    // with the row's content, like a pulled tombstone does.
    try {
      const rows = await database.getAllAsync<PayloadRow>(
        'SELECT payload FROM clips WHERE id = ?',
        id,
      );
      if (rows.length > 0) {
        const existing = JSON.parse(rows[0].payload) as LocalClip;
        if (isVideoClip(existing)) deleteLocalVideoFile(existing.video.file);
        if (isDocumentClip(existing)) deleteLocalDocumentFile(existing.document.file);
      }
    } catch {
      // Fail-soft: recording the outcome matters more.
    }
  }
  if (current) {
    await database.runAsync(
      `UPDATE clips SET kind = ?, board = ?, pinned = ?, deleted = ?, createdAt = ?,
       rev = ?, payload = ?, dirty = 0 WHERE id = ?`,
      current.kind,
      current.board,
      current.pinned ? 1 : 0,
      current.deleted ? 1 : 0,
      current.createdAt,
      current.rev,
      JSON.stringify(current),
      id,
    );
    await bumpLinkChangeCounter();
    return;
  }
  const rows = await database.getAllAsync<PayloadRow>('SELECT payload FROM clips WHERE id = ?', id);
  if (rows.length === 0) return;
  const clip = JSON.parse(rows[0].payload) as LocalClip;
  clip.rev = rev;
  // An accepted unprotect tombstone settles the debt; the
  // clip lives on here as an open phone-only clip.
  if (isVideoClip(clip)) delete clip.video.unprotectPending;
  if (isDocumentClip(clip)) delete clip.document.unprotectPending;
  await database.runAsync(
    'UPDATE clips SET rev = ?, payload = ?, dirty = 0 WHERE id = ?',
    rev,
    JSON.stringify(clip),
    id,
  );
}

/** A record the server rejected outright (e.g. too large): stop
 *  retrying it. It stays local-only at rev 0. */
export async function markPushRejected(id: string): Promise<void> {
  const database = await db();
  await database.runAsync('UPDATE clips SET dirty = 0 WHERE id = ?', id);
}

/** Replace a stored clip's payload in place (the image-digest
 *  migration, materialization, the sealed-blob cache). The columns
 *  derived from the payload don't change in that pass, and the
 *  dirty/rev bookkeeping is untouched — the clip still owes
 *  the server a push. */
export async function rewriteClipPayload(clip: LocalClip): Promise<void> {
  const database = await db();
  await database.runAsync(
    'UPDATE clips SET payload = ? WHERE id = ?',
    JSON.stringify(clip),
    clip.id,
  );
}

/** The newest live clip, for capture de-duplication. */
export async function latestClip(): Promise<LocalClip | null> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE deleted = 0 ORDER BY createdAt DESC LIMIT 1',
  );
  return rows.length > 0 ? (JSON.parse(rows[0].payload) as LocalClip) : null;
}

/** This device's stable id, minted on first use (record origins). */
export async function deviceId(): Promise<string> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    'deviceId',
  );
  if (row) return row.value;
  const id = randomUUID();
  await setMeta('deviceId', id);
  return id;
}

// MARK: - Slice 3: pin / board / delete mutations + local boards

/** Apply a local mutation (pin, board move, delete, snippet
 *  mark, text edit) to one clip:
 *  update the payload + index columns, bump updatedAt (the server's
 *  last-writer-wins key) and mark the row dirty so the next push
 *  carries it. A clip deleted before it ever reached the server
 *  (rev 0) is dropped outright — there is nothing to tombstone.
 *  Returns the mutated clip, or null when the id is unknown or the
 *  clip was dropped. */
export async function mutateClip(
  id: string,
  patch: {
    pinned?: boolean;
    board?: string | null;
    deleted?: boolean;
    isSnippet?: boolean;
    text?: string;
    /** Move the clip into a Protected room (or out, with
     *  null). The room lives in the store column, never the
     *  payload — the patch only steers the column write. */
    room?: ClipRoom | null;
  },
): Promise<LocalClip | null> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE id = ?',
    id,
  );
  if (rows.length === 0) return null;
  const clip = JSON.parse(rows[0].payload) as LocalClip;
  if (patch.pinned !== undefined) clip.pinned = patch.pinned;
  if (patch.board !== undefined) clip.board = patch.board;
  if (patch.deleted !== undefined) clip.deleted = patch.deleted;
  // A text edit rewrites the payload's text only — id, createdAt,
  // pin, board and the snippet flag all ride along untouched.
  // (Text edits and snippet marks are wire-record concepts; a
  // phone-only video clip has neither.) A SEALED payload — a
  // pulled protected record still in wire form — takes neither
  // patch either: writing plaintext into it would defeat the
  // envelope. Sealed rows accept only flag/board/room/deleted
  // patches until the vault materializes them.
  const sealed = !isLocalOnlyClip(clip) && clip.protected !== undefined;
  if (patch.text !== undefined && !isLocalOnlyClip(clip) && !sealed) clip.text = patch.text;
  // Snippets: unmarking deletes the key outright — "absent" is
  // the one canonical spelling of "not a snippet" on the wire.
  if (patch.isSnippet !== undefined && !isLocalOnlyClip(clip) && !sealed) {
    if (patch.isSnippet) clip.isSnippet = true;
    else delete clip.isSnippet;
  }
  clip.updatedAt = Math.floor(Date.now() / 1000);
  if (clip.deleted && isVideoClip(clip)) {
    // A video's bytes are its content and its storage cost:
    // deleting the clip deletes the local file, whichever
    // delete path got here (detail, actions sheet, the
    // history limit, Clear history). A never-synced video
    // (rev 0) drops outright below; a synced Private video
    // keeps a tombstone row so the delete propagates.
    deleteLocalVideoFile(clip.video.file);
  }
  if (clip.deleted && isDocumentClip(clip)) {
    // Same rule for a document: deleting the clip deletes
    // its local bytes, whichever delete path got here; a
    // synced Private document tombstones like any record.
    deleteLocalDocumentFile(clip.document.file);
  }
  if (clip.deleted && clip.rev === 0 && !(await hasLinkedPeers())) {
    await database.runAsync('DELETE FROM clips WHERE id = ?', id);
    await bumpLinkChangeCounter();
    return null;
  }
  if (patch.room !== undefined && (isVideoClip(clip) || isDocumentClip(clip))) {
    // Synced Private media moved to the open library owes
    // the server a tombstone for its sealed record (open
    // media never syncs); re-entering Private cancels the
    // debt. The flag is payload-local, never on the wire.
    const media = isVideoClip(clip) ? clip.video : clip.document;
    if (patch.room === null && clip.rev > 0 && !clip.deleted) {
      media.unprotectPending = true;
    } else if (patch.room !== null) {
      delete media.unprotectPending;
    }
  }
  if (patch.room !== undefined) {
    // The room is a column, not a payload field: the payload
    // write below is unchanged, and this write moves the row
    // between the open library and its room. It rides the
    // same dirty marking — a room move is a mutation the next
    // push carries (encrypted, for a room-bound clip).
    await database.runAsync(
      'UPDATE clips SET room = ?, secret = ? WHERE id = ?',
      patch.room,
      patch.room === 'sensitive' ? 1 : 0,
      id,
    );
  }
  await database.runAsync(
    `UPDATE clips SET kind = ?, board = ?, pinned = ?, deleted = ?, createdAt = ?,
     payload = ?, dirty = 1 WHERE id = ?`,
    clip.kind,
    clip.board,
    clip.pinned ? 1 : 0,
    clip.deleted ? 1 : 0,
    clip.createdAt,
    JSON.stringify(clip),
    id,
  );
  await bumpLinkChangeCounter();
  return clip;
}

const EXTRA_BOARDS_KEY = 'extraBoards';

/** Board names created on this device that no clip carries yet.
 *  Boards are names on records — an empty board exists only here
 *  until its first clip, which is also when other devices see it. */
export async function listExtraBoards(): Promise<string[]> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    EXTRA_BOARDS_KEY,
  );
  if (!row) return [];
  try {
    const parsed: unknown = JSON.parse(row.value);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}

export async function addExtraBoard(name: string): Promise<void> {
  const existing = await listExtraBoards();
  if (existing.includes(name)) return;
  await setMeta(EXTRA_BOARDS_KEY, JSON.stringify([...existing, name]));
}

// MARK: - Snippet fill-in memory + profile name (local only)

const SNIPPET_ANSWERS_KEY = 'snippetAnswers';
const SNIPPET_NAME_KEY = 'snippetName';

type SnippetAnswerMap = Record<string, Record<string, string>>;

async function readSnippetAnswerMap(): Promise<SnippetAnswerMap> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    SNIPPET_ANSWERS_KEY,
  );
  if (!row) return {};
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: SnippetAnswerMap = {};
    for (const [clipId, answers] of Object.entries(parsed)) {
      if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) continue;
      const clean: Record<string, string> = {};
      for (const [name, value] of Object.entries(answers)) {
        if (typeof value === 'string') clean[name] = value;
      }
      out[clipId] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

/** The answers last used for one snippet's placeholders, by
 *  placeholder name. Deliberately local-only: they are typing
 *  memory for this phone's fill-in sheet, not clip data, so
 *  they never enter the sync record. */
export async function getSnippetAnswers(clipId: string): Promise<Record<string, string>> {
  const all = await readSnippetAnswerMap();
  return all[clipId] ?? {};
}

/** Merge answers into one snippet's remembered set (later
 *  values win per placeholder). */
export async function saveSnippetAnswers(
  clipId: string,
  answers: Record<string, string>,
): Promise<void> {
  if (Object.keys(answers).length === 0) return;
  const all = await readSnippetAnswerMap();
  all[clipId] = { ...(all[clipId] ?? {}), ...answers };
  await setMeta(SNIPPET_ANSWERS_KEY, JSON.stringify(all));
}

/** The profile name behind the {myName} snippet placeholder,
 *  '' when none is set. Local-only, like the fill-in memory. */
export async function getSnippetName(): Promise<string> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    SNIPPET_NAME_KEY,
  );
  return row?.value ?? '';
}

export async function setSnippetName(name: string): Promise<void> {
  await setMeta(SNIPPET_NAME_KEY, name);
}

// MARK: - History retention (Settings → History)

/** Tombstone the oldest unpinned live clips until the live
 *  unpinned count fits the limit (0 = Forever, no-op). Deletes
 *  ride the ordinary mutation path, so a synced clip's
 *  tombstone pushes like any other delete and the clip cannot
 *  resurrect from the cloud; a never-synced clip (a secret,
 *  or one still awaiting its first push) is dropped outright
 *  by the same path. Pinned clips are exempt — pinning is the
 *  user's keep-forever mark. Returns how many were removed. */
export async function enforceHistoryLimit(limit: number): Promise<number> {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE deleted = 0 AND pinned = 0',
  );
  const over = (row?.n ?? 0) - limit;
  if (over <= 0) return 0;
  const oldest = await database.getAllAsync<{ id: string }>(
    'SELECT id FROM clips WHERE deleted = 0 AND pinned = 0 ORDER BY createdAt ASC LIMIT ?',
    over,
  );
  for (const clip of oldest) {
    await mutateClip(clip.id, { deleted: true });
  }
  return oldest.length;
}

/** Tombstone every live clip (Settings → Clear history),
 *  pinned included. Same propagation as enforceHistoryLimit:
 *  the tombstones push on the next sync pass, so the cleared
 *  clips stay cleared on the other devices too. Returns how
 *  many were cleared. */
export async function clearAllHistory(): Promise<number> {
  const database = await db();
  const rows = await database.getAllAsync<{ id: string }>(
    'SELECT id FROM clips WHERE deleted = 0',
  );
  for (const clip of rows) {
    await mutateClip(clip.id, { deleted: true });
  }
  return rows.length;
}

/** Every live Protected-room row with its room — the
 *  materialization and vault-adoption passes' input. Payloads
 *  come back exactly as stored (plaintext or sealed). */
export async function listAllRoomRows(): Promise<{ clip: LocalClip; room: ClipRoom }[]> {
  const database = await db();
  const rows = await database.getAllAsync<{ payload: string; room: string }>(
    'SELECT payload, room FROM clips WHERE room IS NOT NULL AND deleted = 0 ORDER BY createdAt DESC',
  );
  return rows.map((row) => ({
    clip: JSON.parse(row.payload) as LocalClip,
    room: row.room === 'private' ? 'private' : 'sensitive',
  }));
}

/** Set a row's room from a wire truth (an LWW outcome whose
 *  winning version carries — or dropped — the envelope),
 *  without dirtying the row: the server already has this
 *  version. */
export async function applyWireRoom(id: string, room: ClipRoom | null): Promise<void> {
  const database = await db();
  await database.runAsync(
    'UPDATE clips SET room = ?, secret = ? WHERE id = ?',
    room,
    room === 'sensitive' ? 1 : 0,
    id,
  );
}

/** Mark every Protected-room row dirty — the passphrase-change
 *  re-seal trigger: after the vault rotates to a new key, each
 *  room row's next push seals it under the new key. */
export async function markAllRoomRowsDirty(): Promise<void> {
  const database = await db();
  await database.runAsync('UPDATE clips SET dirty = 1 WHERE room IS NOT NULL');
}

/** The Sensitive room's retention: a detected secret deletes
 *  itself 24 hours after it was copied — the Mac's pattern
 *  (v2.20.0), applied to the room. Runs through mutateClip, so
 *  a synced clip's expiry pushes as an ordinary tombstone and
 *  a never-synced one is dropped outright; sealed rows expire
 *  by their record's createdAt exactly like materialized ones
 *  (the createdAt column is readable without decrypting).
 *  Private-room clips never expire — privacy is intent, not a
 *  hazard window. Returns how many were purged. */
export const SENSITIVE_TTL_SECONDS = 24 * 60 * 60;

export async function enforceSensitiveExpiry(nowSeconds?: number): Promise<number> {
  const database = await db();
  const cutoff = (nowSeconds ?? Date.now() / 1000) - SENSITIVE_TTL_SECONDS;
  const rows = await database.getAllAsync<{ id: string }>(
    "SELECT id FROM clips WHERE deleted = 0 AND room = 'sensitive' AND createdAt < ?",
    cutoff,
  );
  for (const row of rows) {
    await mutateClip(row.id, { deleted: true });
  }
  return rows.length;
}

// MARK: - Settings device preferences (local only)

/**
 * The Settings toggles and the history limit, stored as meta
 * keys. Like the snippet memory above, they are this phone's
 * own choices — the wipe preserves their keys, so they survive
 * sign-out. Defaults match the behaviour the app shipped with:
 * sync on, duplicate-skipping on, sensitive clips kept local,
 * credentials not hard-excluded, history kept forever.
 */

async function getPrefBool(key: string, fallback: boolean): Promise<boolean> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    key,
  );
  if (!row) return fallback;
  return row.value === '1';
}

async function setPrefBool(key: string, value: boolean): Promise<void> {
  await setMeta(key, value ? '1' : '0');
}

/** Sync master toggle: off means no push and no pull; captures
 *  and mutations keep queueing locally (dirty=1) until it is
 *  switched back on. */
export function getSyncEnabled(): Promise<boolean> {
  return getPrefBool(PREF_SYNC_ENABLED_KEY, true);
}

export function setSyncEnabled(value: boolean): Promise<void> {
  return setPrefBool(PREF_SYNC_ENABLED_KEY, value);
}

/** Wi-Fi-only sync: image uploads wait for a Wi-Fi connection.
 *  The gate itself lives in the push pass (api.ts) and needs
 *  the expo-network native module; the preference is stored
 *  here like the others. */
export function getWifiOnlySync(): Promise<boolean> {
  return getPrefBool(PREF_WIFI_ONLY_KEY, false);
}

export function setWifiOnlySync(value: boolean): Promise<void> {
  return setPrefBool(PREF_WIFI_ONLY_KEY, value);
}

/** Skip duplicates: the capture funnel refuses a clip identical
 *  to the newest one. On by default — that is the behaviour the
 *  app shipped with. */
export function getSkipDuplicates(): Promise<boolean> {
  return getPrefBool(PREF_SKIP_DUPLICATES_KEY, true);
}

export function setSkipDuplicates(value: boolean): Promise<void> {
  return setPrefBool(PREF_SKIP_DUPLICATES_KEY, value);
}

/** Sensitive clips stay on this phone: capture-time detection
 *  marks secrets and they never sync. On by default. */
export function getSecretsLocalOnly(): Promise<boolean> {
  return getPrefBool(PREF_SECRETS_LOCAL_ONLY_KEY, true);
}

export function setSecretsLocalOnly(value: boolean): Promise<void> {
  return setPrefBool(PREF_SECRETS_LOCAL_ONLY_KEY, value);
}

/** Exclude passwords: content detected as a credential is
 *  refused at capture, not saved at all. Off by default —
 *  with the toggle above on, a deliberately saved password is
 *  still protected (it stays on this phone); exclusion is the
 *  stronger, opt-in step. */
export function getExcludeCredentials(): Promise<boolean> {
  return getPrefBool(PREF_EXCLUDE_CREDENTIALS_KEY, false);
}

export function setExcludeCredentials(value: boolean): Promise<void> {
  return setPrefBool(PREF_EXCLUDE_CREDENTIALS_KEY, value);
}

/** History limit: how many unpinned clips to keep. 0 = Forever
 *  (the shipped behaviour, and the default). */
export async function getHistoryLimit(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    PREF_HISTORY_LIMIT_KEY,
  );
  const parsed = row ? Number.parseInt(row.value, 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function setHistoryLimit(limit: number): Promise<void> {
  await setMeta(PREF_HISTORY_LIMIT_KEY, String(Math.max(0, Math.floor(limit))));
}

/** Swipe-to-arm hint: shown under the capture button until
 *  the first private save is armed, then retired for good. */
export function getSwipePrivateHintSeen(): Promise<boolean> {
  return getPrefBool(PREF_SWIPE_PRIVATE_HINT_SEEN_KEY, false);
}

export function setSwipePrivateHintSeen(seen: boolean): Promise<void> {
  return setPrefBool(PREF_SWIPE_PRIVATE_HINT_SEEN_KEY, seen);
}

/** Protected drawer hint: the edge tab nudges until the
 *  drawer is first opened, then stays still for good. */
export function getProtectedDrawerHintSeen(): Promise<boolean> {
  return getPrefBool(PREF_PROTECTED_DRAWER_HINT_SEEN_KEY, false);
}

export function setProtectedDrawerHintSeen(seen: boolean): Promise<void> {
  return setPrefBool(PREF_PROTECTED_DRAWER_HINT_SEEN_KEY, seen);
}

/** Default unlock choice for the vault gate. Fingerprint
 *  unless the user picked PIN in Settings — an unset or
 *  unrecognised value means fingerprint. */
export async function getDefaultUnlock(): Promise<DefaultUnlock> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    PREF_DEFAULT_UNLOCK_KEY,
  );
  return row?.value === 'pin' ? 'pin' : 'fingerprint';
}

export async function setDefaultUnlock(choice: DefaultUnlock): Promise<void> {
  await setMeta(PREF_DEFAULT_UNLOCK_KEY, choice);
  // A Settings pick is explicit and sticks — including a
  // deliberate PIN choice after biometrics arrive.
  await setPrefBool(PREF_DEFAULT_UNLOCK_EXPLICIT_KEY, true);
}

/** Whether the stored default-unlock choice was made
 *  explicitly in Settings (see the key's comment). */
export function getDefaultUnlockExplicit(): Promise<boolean> {
  return getPrefBool(PREF_DEFAULT_UNLOCK_EXPLICIT_KEY, false);
}

/** Fingerprint-default migration (Session 14, step 15):
 *  fingerprint is the default unless the user switched it
 *  in Settings. A legacy stored 'pin' with no explicit
 *  marker — possibly forced while biometrics were missing
 *  from the binary — flips back to fingerprint the first
 *  time biometrics are actually available, and is marked
 *  settled so it never flips again. Returns the choice to
 *  present. */
export async function resolveDefaultUnlock(
  biometricsAvailable: boolean,
): Promise<DefaultUnlock> {
  const choice = await getDefaultUnlock();
  if (
    choice === 'pin' &&
    biometricsAvailable &&
    !(await getDefaultUnlockExplicit())
  ) {
    await setMeta(PREF_DEFAULT_UNLOCK_KEY, 'fingerprint');
    await setPrefBool(PREF_DEFAULT_UNLOCK_EXPLICIT_KEY, true);
    return 'fingerprint';
  }
  return choice;
}

/** Protected access choice for the Gallery doors. Both the
 *  slim strip and the edge tab unless the user picked
 *  otherwise in Settings — an unset or unrecognised value
 *  means both. */
export async function getProtectedAccess(): Promise<ProtectedAccess> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    PREF_PROTECTED_ACCESS_KEY,
  );
  const value = row?.value;
  return value === 'strip' || value === 'edge' || value === 'none' ? value : 'both';
}

export async function setProtectedAccess(choice: ProtectedAccess): Promise<void> {
  await setMeta(PREF_PROTECTED_ACCESS_KEY, choice);
}

/** Protected rooms choice. Both unless the user picked
 *  otherwise in Settings — unset/unrecognised means both. */
export async function getProtectedRooms(): Promise<ProtectedRooms> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    PREF_PROTECTED_ROOMS_KEY,
  );
  const value = row?.value;
  return value === 'private' || value === 'sensitive' || value === 'none'
    ? value
    : 'both';
}

export async function setProtectedRooms(choice: ProtectedRooms): Promise<void> {
  await setMeta(PREF_PROTECTED_ROOMS_KEY, choice);
}

/** Is this room enabled under the Protected rooms choice? */
export function protectedRoomEnabled(choice: ProtectedRooms, room: ClipRoom): boolean {
  return choice === 'both' || choice === room;
}

/** The edge tab's persisted vertical position (fraction of
 *  window height). Unset or invalid means the default. */
export async function getEdgeTabPosition(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    PREF_EDGE_TAB_POSITION_KEY,
  );
  const parsed = row ? Number(row.value) : NaN;
  return Number.isFinite(parsed)
    ? Math.min(1, Math.max(0, parsed))
    : EDGE_TAB_DEFAULT_POSITION;
}

export async function setEdgeTabPosition(fraction: number): Promise<void> {
  const clamped = Math.min(1, Math.max(0, fraction));
  await setMeta(PREF_EDGE_TAB_POSITION_KEY, String(clamped));
}

/** Summary-card style choice for the Gallery. Coloured
 *  unless the user picked transparent in Settings — an
 *  unset or unrecognised value means coloured. */
export async function getSummaryCardStyle(): Promise<SummaryCardStyle> {
  const database = await db();
  const row = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    PREF_SUMMARY_CARD_STYLE_KEY,
  );
  return row?.value === 'transparent' ? 'transparent' : 'coloured';
}

export async function setSummaryCardStyle(style: SummaryCardStyle): Promise<void> {
  await setMeta(PREF_SUMMARY_CARD_STYLE_KEY, style);
}

// MARK: - Device linking rows (Dec 16, 2026)

/** Every row in the store with its room, tombstones
 *  included — the link digest's input. Payloads come back
 *  exactly as stored (open plaintext, room plaintext, room
 *  sealed, or local video/document shape); turning them
 *  into wire records is the link layer's job, because room
 *  rows only ever travel sealed. */
export async function listAllLinkRows(): Promise<
  { clip: LocalClip; room: ClipRoom | null }[]
> {
  const database = await db();
  const rows = await database.getAllAsync<{ payload: string; room: string | null }>(
    'SELECT payload, room FROM clips ORDER BY createdAt ASC',
  );
  return rows.map((row) => ({
    clip: JSON.parse(row.payload) as LocalClip,
    room: row.room === 'private' || row.room === 'sensitive' ? row.room : null,
  }));
}

/**
 * Apply records received over a device link, last-writer-
 * wins per record (updatedAt, then record hash — the same
 * rule the digest exchange uses, re-checked here against
 * the row as stored, because the local library may have
 * moved since the digest was built).
 *
 * An applied record keeps this device's cloud bookkeeping:
 * the existing rev rides along and the row is marked dirty,
 * so if cloud sync is on the clip joins the cloud library
 * on the next push exactly like a local capture would (and
 * if sync is off, nothing leaves the phone). A protected
 * record lands sealed in its room, exactly as a cloud pull
 * lands it; materialization waits for the vault. A winning
 * tombstone deletes local media bytes with the row, like a
 * pulled tombstone does.
 *
 * Returns the ids actually applied (the caller then works
 * out which blobs it still needs).
 */
export async function applyLinkRecords(records: ClipRecord[]): Promise<string[]> {
  const database = await db();
  const applied: string[] = [];
  for (const record of records) {
    const rows = await database.getAllAsync<{ payload: string; room: string | null }>(
      'SELECT payload, room FROM clips WHERE id = ?',
      record.id,
    );
    const existing =
      rows.length > 0 ? (JSON.parse(rows[0].payload) as LocalClip) : null;
    if (existing) {
      // The local row's wire hash: a materialized Private
      // video/document has no wire form of its own (its wire
      // form is the sealed 'file' record), so on an
      // updatedAt tie the local copy stands — it is the
      // same clip, already opened. A strictly newer record
      // (including a tombstone) still wins below.
      const localHash = isLocalOnlyClip(existing)
        ? null
        : recordHash(stripServerFields(existing));
      const candidate = { updatedAt: record.updatedAt, hash: recordHash(record) };
      const current = { updatedAt: existing.updatedAt, hash: localHash ?? candidate.hash };
      if (!recordWins(candidate, current)) continue;
      if (record.deleted) {
        if (isVideoClip(existing)) deleteLocalVideoFile(existing.video.file);
        if (isDocumentClip(existing)) deleteLocalDocumentFile(existing.document.file);
      }
    }
    const stored: StoredClip = {
      ...record,
      rev: existing?.rev ?? 0,
      serverUpdatedAt: existing?.serverUpdatedAt ?? 0,
    };
    await database.runAsync(
      `INSERT INTO clips (id, kind, board, pinned, deleted, createdAt, rev, payload, dirty, room, secret)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind, board = excluded.board, pinned = excluded.pinned,
         deleted = excluded.deleted, createdAt = excluded.createdAt,
         payload = excluded.payload, dirty = 1,
         room = excluded.room, secret = excluded.secret`,
      stored.id,
      stored.kind,
      stored.board,
      stored.pinned ? 1 : 0,
      stored.deleted ? 1 : 0,
      stored.createdAt,
      stored.rev,
      JSON.stringify(stored),
      record.protected?.room ?? null,
      record.protected?.room === 'sensitive' ? 1 : 0,
    );
    applied.push(record.id);
  }
  return applied;
}

function stripServerFields(clip: StoredClip): ClipRecord {
  const { rev: _rev, serverUpdatedAt: _srv, ...rest } = clip;
  return rest;
}
