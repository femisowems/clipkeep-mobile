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

/**
 * A phone-only video clip (video clips v1). Deliberately NOT a
 * ClipRecord: the wire contract has no video kind — its five
 * kinds are pinned by contract/schema.json — and the 380 KB
 * push cap could never carry a video anyway. A video lives
 * only in this device's store, in this payload shape, which
 * the sync types never see: the push queries exclude
 * kind = 'video' rows outright, and the bytes stay in the
 * app's videos directory. `rev` stays 0 forever (the row never
 * reaches the server, so a delete drops it outright — there
 * is nothing to tombstone) and `serverUpdatedAt` is an inert
 * placeholder, keeping the store's payload handling uniform.
 */
export interface VideoClip {
  schema: 1;
  id: string;
  kind: 'video';
  video: {
    /** Stored file name inside the app's videos directory. */
    file: string;
    /** The name the share arrived with (tile, detail, search). */
    name: string;
    /** Bytes on disk — the intake cap is enforced against it. */
    size: number;
    /** Filled in when the video module can read the file at
     *  intake; the tile/detail players learn it live otherwise. */
    durationMs?: number;
    width?: number;
    height?: number;
  };
  sourceApp?: string;
  /** Seconds since 1970. */
  createdAt: number;
  /** Touched on ANY mutation. */
  updatedAt: number;
  pinned: boolean;
  board: string | null;
  origin: { deviceId: string; platform: string };
  /** Tombstone flag — deletes are rows, not absences. */
  deleted: boolean;
  rev: number;
  serverUpdatedAt: number;
}

/** What the local store and the Gallery actually hold: synced
 *  wire records plus phone-only video clips. Sync code paths
 *  (api.ts, the push queries) only ever see StoredClip. */
export type LocalClip = StoredClip | VideoClip;

export function isVideoClip(clip: LocalClip): clip is VideoClip {
  return clip.kind === 'video';
}
