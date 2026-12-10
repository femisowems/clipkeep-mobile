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
 * clip's bytes (image, or a Private video/document),
 * encrypted the same way and addressed in S3 by the sha256
 * of the CIPHERTEXT — the presign route never sees
 * plaintext bytes for a protected clip.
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
    /** The presign extension / content-type key. Image blobs
     *  carry the plaintext image extension (png, jpg, …);
     *  Private video/document blobs always carry 'bin'
     *  (application/octet-stream) — the true extension, name
     *  and MIME type are inside the sealed content, never on
     *  the wire. */
    ext: string;
    /** Ciphertext byte length. */
    size: number;
    /** Base64, 12 bytes — the blob's GCM nonce. For a
     *  chunked blob this is the BASE nonce; chunk i seals
     *  under the base nonce with its last four bytes XORed
     *  with the big-endian uint32 chunk index. */
    nonce: string;
    /** Plaintext chunk size for a chunked blob (Private
     *  video/document bytes): the ciphertext object is the
     *  concatenation of per-chunk AES-256-GCM outputs, each
     *  chunkSize plaintext bytes + a 16-byte tag (the last
     *  chunk may be short). Absent = the whole blob is one
     *  GCM output (protected images). */
    chunkSize?: number;
  };
}

/** The plaintext a ProtectedEnvelope seals: the record's
 *  content keys, serialized as JSON. `image.sha256` is the
 *  PLAINTEXT digest (the content identity local files are
 *  addressed by); the envelope's blob block addresses the
 *  encrypted copy in the cloud.
 *
 *  Private video/document records travel on the wire as
 *  kind 'file' (the backend's kind set is closed — a
 *  'video' kind would reject the whole push batch), so the
 *  TRUE kind lives here: exactly one of `video` /
 *  `document` is present, carrying the display name, true
 *  extension (inside `file`), MIME type, plaintext size
 *  and plaintext sha256. A protected 'file' record whose
 *  content carries `file` instead is the older metadata-
 *  only file clip. No thumbnail rides in the content: the
 *  record stays metadata-small (the 380 KB push cap), and
 *  each client generates its own poster from the bytes. */
export interface ProtectedContent {
  text?: string;
  linkTitle?: string;
  ocrText?: string;
  image?: { file: string; sha256: string; width?: number; height?: number };
  file?: { name: string; size: number; bytesSynced: boolean };
  video?: {
    /** Stored file name (clip id + true extension). */
    file: string;
    name: string;
    /** Plaintext byte length. */
    size: number;
    /** 64 lowercase hex — sha256 of the PLAINTEXT bytes. */
    sha256: string;
    mimeType?: string;
    durationMs?: number;
    width?: number;
    height?: number;
  };
  document?: {
    file: string;
    name: string;
    size: number;
    sha256: string;
    mimeType: string;
  };
}

/** A locally cached sealed-blob descriptor for a Private
 *  video/document clip (device-local payload only — never
 *  on the wire). It lets a metadata-only mutation (pin,
 *  room move) re-push the same envelope blob without
 *  re-sealing and re-uploading up to 200 MB, and makes a
 *  failed upload retry deterministically: re-sealing the
 *  same plaintext under the same key + base nonce
 *  reproduces the identical ciphertext address, so the
 *  presign existence check dedupes it. `keyCheck` (the
 *  sha256 of the vault key, as in protected-crypto) binds
 *  the cache to one key — a PIN change invalidates it and
 *  the next push re-seals under the new key. */
export interface SealedBlobCache {
  sha256: string;
  ext: 'bin';
  size: number;
  nonce: string;
  chunkSize: number;
  plaintextSha256: string;
  plaintextSize: number;
  keyCheck: string;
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
 * A video clip in this device's store. Deliberately NOT a
 * ClipRecord: the wire contract has no video kind — its five
 * kinds are pinned by contract/schema.json — and the 380 KB
 * push cap could never carry video bytes anyway. In the open
 * library a video is phone-only (the plaintext push query
 * excludes kind = 'video' outright, bytes in the app's
 * videos directory, `rev` 0). In the Private room it syncs
 * ENCRYPTED (Dec 10, 2026): the push transform seals it into
 * a kind 'file' wire record whose content carries the true
 * kind, with the bytes as a chunked sealed blob — and a
 * sealed record materializes back into this shape at vault
 * unlock. `serverUpdatedAt` is the server stamp once synced,
 * an inert placeholder before.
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
    /** Plaintext sha256, learned at first seal/materialize. */
    sha256?: string;
    mimeType?: string;
    /** Device-local sealed-blob cache (see SealedBlobCache). */
    sealedBlob?: SealedBlobCache;
    /** Device-local: this synced Private clip was moved back
     *  to the open library and owes the server a tombstone
     *  for its sealed record. Cleared when the tombstone is
     *  accepted, or if the clip re-enters Private first. */
    unprotectPending?: boolean;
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
 * A document clip in this device's store (curated document
 * shares, Dec 10, 2026): a PDF / Office / text document
 * shared into ClipKeep. In the open library it is
 * phone-only — the plaintext push query excludes
 * kind = 'document' outright, because syncing metadata
 * without bytes would strand a name-only clip on every
 * other device. In the Private room it syncs ENCRYPTED
 * exactly like a Private video: a kind 'file' wire record,
 * true kind + name + MIME type inside the sealed content,
 * bytes as a chunked sealed blob, materializing back into
 * this shape at vault unlock.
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
    /** Plaintext sha256, learned at first seal/materialize. */
    sha256?: string;
    /** Device-local sealed-blob cache (see SealedBlobCache). */
    sealedBlob?: SealedBlobCache;
    /** Device-local unprotect tombstone owed (see VideoClip). */
    unprotectPending?: boolean;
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
 *  wire records plus video and document clips in their local
 *  shape (phone-only in the open library; sealed kind 'file'
 *  records on the wire when Private). */
export type LocalClip = StoredClip | VideoClip | DocumentClip;

export function isVideoClip(clip: LocalClip): clip is VideoClip {
  return clip.kind === 'video';
}

export function isDocumentClip(clip: LocalClip): clip is DocumentClip {
  return clip.kind === 'document';
}

/** A clip in its local video/document shape — not itself a
 *  wire record (a Private one pushes only through the sealed
 *  transform), with no text/snippet semantics. */
export function isLocalOnlyClip(clip: LocalClip): clip is VideoClip | DocumentClip {
  return clip.kind === 'video' || clip.kind === 'document';
}
