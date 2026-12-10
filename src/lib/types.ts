/**
 * The encryption envelope a Protected-room record carries on
 * the wire (Dec 10, 2026). The record's content keys (text,
 * linkTitle, image, ocrText, file) are ABSENT — everything
 * content-bearing lives inside `ct`, AES-256-GCM under the
 * vault key (PBKDF2-HMAC-SHA256 of the user's vault
 * passphrase; the per-vault salt and iteration count travel
 * in the envelope so any device with the passphrase derives
 * the same key). The backend stores the envelope verbatim
 * and can read none of it. `blob`, when present, is the
 * clip's image bytes, encrypted the same way and addressed
 * in S3 by the sha256 of the CIPHERTEXT — the presign route
 * never sees plaintext bytes for a protected clip.
 */
export interface ProtectedEnvelope {
  v: 1;
  room: 'sensitive' | 'private';
  /** Base64, 16 bytes — the per-vault KDF salt. */
  kdfSalt: string;
  /** PBKDF2-HMAC-SHA256 iteration count. */
  iter: number;
  /** Base64, 12 bytes — this record's GCM nonce. */
  nonce: string;
  /** Base64 — ciphertext + GCM tag of the content JSON. */
  ct: string;
  blob?: {
    /** 64 lowercase hex — sha256 of the ciphertext bytes. */
    sha256: string;
    /** The plaintext file extension (the presign content type). */
    ext: string;
    /** Ciphertext byte length. */
    size: number;
    /** Base64, 12 bytes — the blob's GCM nonce. */
    nonce: string;
  };
}

/** The plaintext a ProtectedEnvelope seals: the record's
 *  content keys, serialized as JSON. `image.sha256` is the
 *  PLAINTEXT digest (the content identity local files are
 *  addressed by); the envelope's blob block addresses the
 *  encrypted copy in the cloud. */
export interface ProtectedContent {
  text?: string;
  linkTitle?: string;
  ocrText?: string;
  image?: { file: string; sha256: string; width?: number; height?: number };
  file?: { name: string; size: number; bytesSynced: boolean };
}

/**
 * The clip sync record — the on-the-wire contract every ClipKeep
 * client speaks (backend lambda/shared.ts, MOBILE-C-RESEARCH §5.2).
 * There is deliberately no `sensitive` field: sensitivity is a
 * Protected-room membership, and a protected record speaks it
 * through the `protected` envelope below, with its content
 * sealed inside — never as plaintext keys.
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
  /** Present only on Protected-room records: the encryption
   *  envelope. When it is set, the content keys above are
   *  absent — the record is sealed. */
  protected?: ProtectedEnvelope;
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

/**
 * A phone-only document clip (curated document shares,
 * Dec 10, 2026): a PDF / Office / text document shared into
 * ClipKeep. Deliberately NOT the wire contract's 'file'
 * kind — that kind is a Mac-copied file whose metadata
 * syncs, and a shared document's bytes live only on this
 * phone, so syncing its metadata would strand a name-only
 * clip on every other device. Like VideoClip, a document
 * lives only in this device's store, in a shape the sync
 * types never see: the push queries exclude kind =
 * 'document' outright (both the plaintext and the encrypted
 * room path), the bytes stay in the app's documents
 * directory, `rev` stays 0 forever, and a delete drops the
 * row and the bytes outright.
 */
export interface DocumentClip {
  schema: 1;
  id: string;
  kind: 'document';
  document: {
    /** Stored file name inside the app's documents directory. */
    file: string;
    /** The name the share arrived with (tile, detail, search). */
    name: string;
    /** Bytes on disk — the intake cap is enforced against it. */
    size: number;
    /** The curated MIME type validated at intake — the type
     *  the system viewer is handed on Open. */
    mimeType: string;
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
 *  wire records plus phone-only video and document clips.
 *  Sync code paths (api.ts, the push queries) only ever see
 *  StoredClip. */
export type LocalClip = StoredClip | VideoClip | DocumentClip;

export function isVideoClip(clip: LocalClip): clip is VideoClip {
  return clip.kind === 'video';
}

export function isDocumentClip(clip: LocalClip): clip is DocumentClip {
  return clip.kind === 'document';
}

/** A clip that exists only on this phone — not a wire
 *  record, never pushed, no text/snippet/sealed semantics. */
export function isLocalOnlyClip(clip: LocalClip): clip is VideoClip | DocumentClip {
  return clip.kind === 'video' || clip.kind === 'document';
}
