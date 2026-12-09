import { randomUUID } from 'expo-crypto';
import * as SQLite from 'expo-sqlite';

import type { StoredClip } from './types';

/**
 * The local clip store (expo-sqlite). Clips live as one row per
 * record: extracted columns for filtering/sorting plus the full
 * wire record as JSON in `payload`. The pull watermark lives in
 * `meta` and is only advanced after a page is fully applied —
 * the same discipline the Mac's sync engine uses.
 */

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

/** All live clips, pinned first, newest first — the gallery order. */
export async function listClips(): Promise<StoredClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE deleted = 0 ORDER BY pinned DESC, createdAt DESC',
  );
  return rows.map((row) => JSON.parse(row.payload) as StoredClip);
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
 *  device-local snippet memory (the remembered fill-in answers and
 *  the {myName} profile name) is NOT account data: it is kept on
 *  this phone only, by design, and survives sign-out. */
export async function wipeLocalStore(): Promise<void> {
  const database = await db();
  await database.execAsync(
    `DELETE FROM clips;
     DELETE FROM meta WHERE key NOT IN ('${SNIPPET_ANSWERS_KEY}', '${SNIPPET_NAME_KEY}');`,
  );
}

// MARK: - Slice 2: local capture + push bookkeeping

/** Insert a clip created on this device. It starts at rev 0 with
 *  dirty=1 — the push pass assigns its server rev. */
export async function insertLocalClip(clip: StoredClip): Promise<void> {
  const database = await db();
  await database.runAsync(
    `INSERT INTO clips (id, kind, board, pinned, deleted, createdAt, rev, payload, dirty)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1)`,
    clip.id,
    clip.kind,
    clip.board,
    clip.pinned ? 1 : 0,
    clip.deleted ? 1 : 0,
    clip.createdAt,
    JSON.stringify({ ...clip, rev: 0 }),
  );
}

/** Clips with changes the server has not accepted yet, oldest first
 *  (push order). Tombstones are included once the server knows the
 *  clip (rev > 0) — a delete of a never-pushed clip is dropped
 *  locally by mutateClip instead. */
export async function listPendingPush(): Promise<StoredClip[]> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE dirty = 1 AND (deleted = 0 OR rev > 0) ORDER BY createdAt ASC',
  );
  return rows.map((row) => JSON.parse(row.payload) as StoredClip);
}

export async function countPendingPush(): Promise<number> {
  const database = await db();
  const row = await database.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM clips WHERE dirty = 1 AND (deleted = 0 OR rev > 0)',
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
export async function latestClip(): Promise<StoredClip | null> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE deleted = 0 ORDER BY createdAt DESC LIMIT 1',
  );
  return rows.length > 0 ? (JSON.parse(rows[0].payload) as StoredClip) : null;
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
): Promise<StoredClip | null> {
  const database = await db();
  const rows = await database.getAllAsync<PayloadRow>(
    'SELECT payload FROM clips WHERE id = ?',
    id,
  );
  if (rows.length === 0) return null;
  const clip = JSON.parse(rows[0].payload) as StoredClip;
  if (patch.pinned !== undefined) clip.pinned = patch.pinned;
  if (patch.board !== undefined) clip.board = patch.board;
  if (patch.deleted !== undefined) clip.deleted = patch.deleted;
  // A text edit rewrites the payload's text only — id, createdAt,
  // pin, board and the snippet flag all ride along untouched.
  if (patch.text !== undefined) clip.text = patch.text;
  // Snippets: unmarking deletes the key outright — "absent" is
  // the one canonical spelling of "not a snippet" on the wire.
  if (patch.isSnippet !== undefined) {
    if (patch.isSnippet) clip.isSnippet = true;
    else delete clip.isSnippet;
  }
  clip.updatedAt = Math.floor(Date.now() / 1000);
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
