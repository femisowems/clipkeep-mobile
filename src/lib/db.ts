import { randomUUID } from 'expo-crypto';
import * as SQLite from 'expo-sqlite';

import { isVideoClip, type LocalClip, type StoredClip } from './types';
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

/** Apply one pull page: upsert every row (tombstones included),
 *  then advance the watermark to the page's last rev. */
export async function applyPullPage(items: StoredClip[], nextSinceRev: number): Promise<void> {
  const database = await db();
  await database.withTransactionAsync(async () => {
    for (const clip of items) {
      await database.runAsync(
        `INSERT INTO clips (id, kind, board, pinned, deleted, createdAt, rev, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind, board = excluded.board, pinned = excluded.pinned,
           deleted = excluded.deleted, createdAt = excluded.createdAt,
           rev = excluded.rev, payload = excluded.payload`,
        clip.id,
        clip.kind,
        clip.board,
        clip.pinned ? 1 : 0,
        clip.deleted ? 1 : 0,
        clip.createdAt,
        clip.rev,
        JSON.stringify(clip),
      );
    }
  });
  await setMeta('lastRev', String(nextSinceRev));
}

interface PayloadRow {
  payload: string;
}

/** All live clips, pinned first, newest first — the gallery
 *  order. Phone-only video clips ride along: the store holds
 *  them in the same table, in their own payload shape. */
export async function listClips(): Promise<LocalClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE deleted = 0 ORDER BY pinned DESC, createdAt DESC',
  );
  return rows.map((row) => JSON.parse(row.payload) as LocalClip);
}

export interface BoardCount {
  name: string;
  count: number;
}

/** Boards with live-clip counts, alphabetical — boards are names on
 *  records, there is no separate board list on the wire. */
export async function listBoards(): Promise<BoardCount[]> {
  const database = await db();
  const rows = await database.getAllAsync<{ board: string; n: number }>(
    'SELECT board, COUNT(*) AS n FROM clips WHERE deleted = 0 AND board IS NOT NULL GROUP BY board ORDER BY board ASC',
  );
  return rows.map((row) => ({ name: row.board, count: row.n }));
}

export async function countClips(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE deleted = 0',
  );
  return row?.n ?? 0;
}

export async function countPinned(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE deleted = 0 AND pinned = 1',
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
    const videoRows = await database.getAllAsync<PayloadRow>(
      "SELECT payload FROM clips WHERE kind = 'video'",
    );
    for (const row of videoRows) {
      const clip = JSON.parse(row.payload) as LocalClip;
      if (isVideoClip(clip)) deleteLocalVideoFile(clip.video.file);
    }
  } catch {
    // Fail-soft: the wipe itself must still happen.
  }
  await database.execAsync(
    `DELETE FROM clips;
     DELETE FROM meta WHERE key NOT IN (
       '${SNIPPET_ANSWERS_KEY}', '${SNIPPET_NAME_KEY}',
       '${PREF_SYNC_ENABLED_KEY}', '${PREF_WIFI_ONLY_KEY}',
       '${PREF_SKIP_DUPLICATES_KEY}', '${PREF_SECRETS_LOCAL_ONLY_KEY}',
       '${PREF_EXCLUDE_CREDENTIALS_KEY}', '${PREF_HISTORY_LIMIT_KEY}'
     );`,
  );
}

// MARK: - Slice 2: local capture + push bookkeeping

/** Insert a clip created on this device. It starts at rev 0 with
 *  dirty=1 — the push pass assigns its server rev. A clip the
 *  capture funnel flagged secret is stored with secret=1: the
 *  push queries exclude it, so it stays on this phone only.
 *  A video clip also starts dirty, but the push queries exclude
 *  kind = 'video' outright — it is phone-only by kind, not by
 *  flag, and never enters the sync stream. */
export async function insertLocalClip(clip: LocalClip, secret = false): Promise<void> {
  const database = await db();
  await database.runAsync(
    `INSERT INTO clips (id, kind, board, pinned, deleted, createdAt, rev, payload, dirty, secret)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, ?)`,
    clip.id,
    clip.kind,
    clip.board,
    clip.pinned ? 1 : 0,
    clip.deleted ? 1 : 0,
    clip.createdAt,
    JSON.stringify({ ...clip, rev: 0 }),
    secret ? 1 : 0,
  );
}

/** Ids of the live clips marked secret (this phone only). The
 *  flag is deliberately not part of the record, so the UI asks
 *  for the id set when it needs to badge them. */
export async function listSecretClipIds(): Promise<Set<string>> {
  const database = await db();
  const rows = await database.getAllAsync<{ id: string }>(
    'SELECT id FROM clips WHERE secret = 1 AND deleted = 0',
  );
  return new Set(rows.map((row) => row.id));
}

/** Clips with changes the server has not accepted yet, oldest first
 *  (push order). Tombstones are included once the server knows the
 *  clip (rev > 0) — a delete of a never-pushed clip is dropped
 *  locally by mutateClip instead. Video rows are excluded by
 *  kind: a video is phone-only and must never enter the sync
 *  stream, whatever its dirty flag says. */
export async function listPendingPush(): Promise<StoredClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    "SELECT payload FROM clips WHERE dirty = 1 AND secret = 0 AND kind != 'video' AND (deleted = 0 OR rev > 0) ORDER BY createdAt ASC",
  );
  return rows.map((row) => JSON.parse(row.payload) as StoredClip);
}

export async function countPendingPush(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM clips WHERE dirty = 1 AND secret = 0 AND kind != 'video' AND (deleted = 0 OR rev > 0)",
  );
  return row?.n ?? 0;
}

/** Record a push outcome for one clip. When the server returned a
 *  winning stored version (LWW loss), adopt it wholesale. */
export async function markPushed(id: string, rev: number, current?: StoredClip): Promise<void> {
  const database = await db();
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
    return;
  }
  const rows = await database.getAllAsync<PayloadRow>('SELECT payload FROM clips WHERE id = ?', id);
  if (rows.length === 0) return;
  const clip = JSON.parse(rows[0].payload) as StoredClip;
  clip.rev = rev;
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
 *  migration rewrites image.sha256 / image.file). The columns
 *  derived from the payload don't change in that pass, and the
 *  dirty/rev bookkeeping is untouched — the clip still owes
 *  the server a push. */
export async function rewriteClipPayload(clip: StoredClip): Promise<void> {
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
  // phone-only video clip has neither.)
  if (patch.text !== undefined && !isVideoClip(clip)) clip.text = patch.text;
  // Snippets: unmarking deletes the key outright — "absent" is
  // the one canonical spelling of "not a snippet" on the wire.
  if (patch.isSnippet !== undefined && !isVideoClip(clip)) {
    if (patch.isSnippet) clip.isSnippet = true;
    else delete clip.isSnippet;
  }
  clip.updatedAt = Math.floor(Date.now() / 1000);
  if (clip.deleted && isVideoClip(clip)) {
    // A video's bytes are its content and its storage cost:
    // deleting the clip deletes the file, whichever delete
    // path got here (detail, actions sheet, the history
    // limit, Clear history). The row itself is dropped just
    // below — a video is always rev 0, there is no server
    // copy to tombstone for.
    deleteLocalVideoFile(clip.video.file);
  }
  if (clip.deleted && clip.rev === 0) {
    await database.runAsync('DELETE FROM clips WHERE id = ?', id);
    return null;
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
