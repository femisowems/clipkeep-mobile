/**
 * The clip sync record — the on-the-wire contract every ClipKeep
 * client speaks (backend lambda/shared.ts, MOBILE-C-RESEARCH §5.2).
 * Sensitive clips never enter this format: exclusion happens at
 * capture time on each device, so there is deliberately no
 * `sensitive` field.
 */
export interface ClipRecord {
  schema: 1;
  id: string;
  kind: 'text' | 'link' | 'image' | 'file' | 'color';
  text?: string;
  linkTitle?: string;
  image?: { file: string; sha256: string; width?: number; height?: number };
  ocrText?: string;
  file?: { name: string; size: number; bytesSynced: boolean };
  sourceApp?: string;
  sourceId?: string | null;
  /** Seconds since 1970. */
  createdAt: number;
  /** Touched on ANY mutation. */
  updatedAt: number;
  pinned: boolean;
  /** Snippet template (roadmap #8): the text carries {placeholders}
   *  that are filled in at use time. Absent = not a snippet. */
  isSnippet?: boolean;
  board: string | null;
  origin: { deviceId: string; platform: string };
  /** Tombstone flag — deletes are rows, not absences. */
  deleted: boolean;
}

/** A clip as returned by the server: the record plus the
 *  server-stamped ordering fields. `rev` is the delta-pull cursor. */
export interface StoredClip extends ClipRecord {
  rev: number;
  serverUpdatedAt: number;
}

export interface PullPage {
  items: StoredClip[];
  currentRev: number;
  nextSinceRev: number;
  hasMore: boolean;
}
