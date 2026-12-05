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

/** Drop everything local (sign-out). The next sign-in re-pulls from
 *  rev 0. */
export async function wipeLocalStore(): Promise<void> {
  const database = await db();
  await database.execAsync('DELETE FROM clips; DELETE FROM meta;');
}
