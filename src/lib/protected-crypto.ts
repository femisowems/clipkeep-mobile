import { gcm } from '@noble/ciphers/aes.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import * as Crypto from 'expo-crypto';

import type { ProtectedContent, ProtectedEnvelope } from './types';

/**
 * The Protected rooms' cryptography (Dec 10, 2026) — the one
 * place the vault key is derived and the one place envelopes
 * are sealed and opened. Pure functions over noble's audited
 * primitives (@noble/hashes, @noble/ciphers — no native
 * module, so this ships over the air and runs identically on
 * every client; the Mac speaks the same formats through
 * CommonCrypto/CryptoKit).
 *
 * The design, in plain terms:
 * - The user sets ONE vault passphrase. The key is
 *   PBKDF2-HMAC-SHA256(passphrase, salt, iterations) → 32
 *   bytes. The salt is per-VAULT (one salt for the whole
 *   vault, minted when the passphrase is first set) and the
 *   iteration count is 210,000 — both travel inside every
 *   envelope, so any device where the user types the same
 *   passphrase derives the same key. Nothing about the key
 *   or passphrase is ever stored server-side or synced.
 * - Each record is sealed with AES-256-GCM under that key
 *   with its own random 12-byte nonce. The GCM tag is the
 *   integrity check: a wrong passphrase fails decryption
 *   outright, which is also how a second device verifies the
 *   passphrase it was given — no separate password verifier
 *   ever leaves the device.
 * - Image bytes for a protected clip are sealed the same way
 *   and addressed in S3 by the sha256 of the CIPHERTEXT, so
 *   the presign route and the bucket only ever see ciphertext.
 *
 * Test vector (asserted in the contract test, and on the Mac
 * in tests.swift): passphrase "correct horse battery staple",
 * salt = 16 × 0x07, iter 1000 → key ad95c12f…873c; sealing
 * {"text":"hunter2"} with nonce 12 × 0x03 → ct
 * MEjyPziWvBqRPdg2VIRHNwkG+S9+1Ta/8PtsgZXJ+z+SQA==.
 */

export const VAULT_KDF_ITERATIONS = 210_000;
export const VAULT_SALT_BYTES = 16;
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

// MARK: - Base64 (standard alphabet, padded — the wire spelling)

/** Hand-rolled so the envelope format never depends on which
 *  base64 polyfill the JS runtime happens to carry. */
export function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[a >> 2];
    out += alphabet[((a & 0x03) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? alphabet[((b & 0x0f) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? alphabet[c & 0x3f] : '=';
  }
  return out;
}

export function base64ToBytes(text: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = alphabet.indexOf(clean[i]);
    const b = alphabet.indexOf(clean[i + 1]);
    const c = clean[i + 2] === '=' ? -1 : alphabet.indexOf(clean[i + 2]);
    const d = clean[i + 3] === '=' ? -1 : alphabet.indexOf(clean[i + 3]);
    out.push(((a << 2) | (b >> 4)) & 0xff);
    if (c >= 0) out.push((((b & 0x0f) << 4) | (c >> 2)) & 0xff);
    if (d >= 0) out.push((((c & 0x03) << 6) | d) & 0xff);
  }
  return new Uint8Array(out);
}

// MARK: - Key derivation

/** Random bytes from the platform CSPRNG (expo-crypto) — the
 *  one randomness source for salts and nonces. */
export function randomBytes(count: number): Uint8Array {
  return Crypto.getRandomBytes(count);
}

/** Derive the 32-byte vault key from a passphrase. Async:
 *  PBKDF2 at 210k iterations is deliberately expensive, and
 *  the async form keeps it off the JS thread's critical path
 *  in chunks. */
export async function deriveVaultKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  return pbkdf2Async(sha256, utf8ToBytes(passphrase), salt, {
    c: iterations,
    dkLen: KEY_BYTES,
  });
}

/** A check value for a derived key: the hex sha256 of the key
 *  itself. Stored on-device only — it lets this device verify
 *  a typed passphrase without keeping the passphrase, and it
 *  never leaves the device (it is NOT part of any envelope). */
export function keyCheckHex(key: Uint8Array): string {
  return bytesToHex(sha256(key));
}

/** The vault check value: an encryption of a known constant.
 *  Verifying a passphrase against a fresh vault (no records
 *  yet, nothing synced) needs something to decrypt — this is
 *  it. Same wire shape as a record envelope minus the room. */
const CHECK_PLAINTEXT = 'clipkeep-vault-check-v1';

export function sealVaultCheck(key: Uint8Array, salt: Uint8Array, iterations: number): {
  kdfSalt: string;
  iter: number;
  nonce: string;
  ct: string;
} {
  const nonce = randomBytes(NONCE_BYTES);
  const ct = gcm(key, nonce).encrypt(utf8ToBytes(CHECK_PLAINTEXT));
  return {
    kdfSalt: bytesToBase64(salt),
    iter: iterations,
    nonce: bytesToBase64(nonce),
    ct: bytesToBase64(ct),
  };
}

export function openVaultCheck(
  key: Uint8Array,
  check: { nonce: string; ct: string },
): boolean {
  try {
    const plain = gcm(key, base64ToBytes(check.nonce)).decrypt(base64ToBytes(check.ct));
    return new TextDecoder().decode(plain) === CHECK_PLAINTEXT;
  } catch {
    return false;
  }
}

// MARK: - Record envelopes

/** Seal a record's content into its wire envelope. The caller
 *  supplies the vault's salt + iterations (identical in every
 *  envelope the vault produces) and, for image clips, the
 *  already-sealed blob descriptor. */
export function sealContent(
  key: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  room: ProtectedEnvelope['room'],
  content: ProtectedContent,
  blob?: ProtectedEnvelope['blob'],
  /** Caller-supplied nonce — device linking seals
   *  deterministically (nonce derived from key + content
   *  hash) so an unchanged record's envelope is byte-stable
   *  across sync rounds and the digest does not churn.
   *  Every other caller leaves this unset and gets a fresh
   *  random nonce. */
  fixedNonce?: Uint8Array,
): ProtectedEnvelope {
  const nonce = fixedNonce ?? randomBytes(NONCE_BYTES);
  const ct = gcm(key, nonce).encrypt(utf8ToBytes(JSON.stringify(content)));
  const envelope: ProtectedEnvelope = {
    v: 1,
    room,
    kdfSalt: bytesToBase64(salt),
    iter: iterations,
    nonce: bytesToBase64(nonce),
    ct: bytesToBase64(ct),
  };
  if (blob) envelope.blob = blob;
  return envelope;
}

/** Open an envelope. Throws on a wrong key or tampered
 *  ciphertext (the GCM tag check) — callers treat a throw as
 *  "this key does not open this vault". */
export function openContent(key: Uint8Array, envelope: ProtectedEnvelope): ProtectedContent {
  const plain = gcm(key, base64ToBytes(envelope.nonce)).decrypt(base64ToBytes(envelope.ct));
  return JSON.parse(new TextDecoder().decode(plain)) as ProtectedContent;
}

/** Verify a key against any envelope (decrypt-or-fail) — how
 *  a device with no local check value confirms a passphrase:
 *  if the key opens a real record, it is the vault's key. */
export function keyOpensEnvelope(key: Uint8Array, envelope: ProtectedEnvelope): boolean {
  try {
    openContent(key, envelope);
    return true;
  } catch {
    return false;
  }
}

// MARK: - Blob sealing (image bytes)

export interface SealedBlob {
  bytes: Uint8Array;
  /** sha256 of the CIPHERTEXT — the S3 address. */
  sha256Hex: string;
  nonce: Uint8Array;
}

export function sealBlob(
  key: Uint8Array,
  plaintext: Uint8Array,
  /** Deterministic nonce for device linking — see
   *  sealContent's fixedNonce. */
  fixedNonce?: Uint8Array,
): SealedBlob {
  const nonce = fixedNonce ?? randomBytes(NONCE_BYTES);
  const bytes = gcm(key, nonce).encrypt(plaintext);
  return { bytes, sha256Hex: bytesToHex(sha256(bytes)), nonce };
}

export function openBlob(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  return gcm(key, nonce).decrypt(ciphertext);
}

/** sha256 hex of arbitrary bytes (the plaintext content
 *  identity, e.g. a protected image's local file name). */
export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

// MARK: - Chunked blob sealing (Private video/document bytes)

/**
 * A Private video/document blob is sealed in chunks so a
 * 200 MB file never sits in the JS heap whole (plaintext +
 * ciphertext + an upload copy would OOM the app): the
 * plaintext is split into BLOB_CHUNK_BYTES pieces, each
 * sealed as its own AES-256-GCM output (chunk + 16-byte
 * tag), and the ciphertext object is their concatenation,
 * addressed by the sha256 of the whole ciphertext exactly
 * like an image blob. Chunk i seals under the envelope's
 * base nonce with its last four bytes XORed with the
 * big-endian uint32 index — distinct nonces per chunk
 * under one key, reproducible on every client (the Mac
 * speaks the same derivation). Integrity is anchored
 * twice: every chunk's GCM tag, plus the whole-object
 * ciphertext sha256 in the envelope and the plaintext
 * sha256 inside the sealed content, both verified while
 * streaming on download. A reordered, truncated or swapped
 * chunk fails at least one of those checks before anything
 * materializes.
 */
export const BLOB_CHUNK_BYTES = 4 * 1024 * 1024;
export const GCM_TAG_BYTES = 16;

/** The nonce chunk `index` of a chunked blob seals under. */
export function chunkNonce(baseNonce: Uint8Array, index: number): Uint8Array {
  const nonce = new Uint8Array(baseNonce);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  const tail = view.getUint32(nonce.byteLength - 4, false);
  view.setUint32(nonce.byteLength - 4, (tail ^ index) >>> 0, false);
  return nonce;
}

export function sealBlobChunk(
  key: Uint8Array,
  baseNonce: Uint8Array,
  index: number,
  plaintext: Uint8Array,
): Uint8Array {
  return gcm(key, chunkNonce(baseNonce, index)).encrypt(plaintext);
}

export function openBlobChunk(
  key: Uint8Array,
  baseNonce: Uint8Array,
  index: number,
  ciphertext: Uint8Array,
): Uint8Array {
  return gcm(key, chunkNonce(baseNonce, index)).decrypt(ciphertext);
}

/** Ciphertext length of a chunked blob over `plaintextSize`
 *  bytes at `chunkSize` — the envelope's blob.size must
 *  equal this exactly, or the object is not the blob the
 *  envelope describes. */
export function chunkedBlobSize(plaintextSize: number, chunkSize: number): number {
  if (plaintextSize === 0) return GCM_TAG_BYTES;
  const chunks = Math.ceil(plaintextSize / chunkSize);
  return plaintextSize + chunks * GCM_TAG_BYTES;
}

/** An incremental sha256 for streaming file hashing —
 *  bounded memory at any file size. */
export interface Sha256Stream {
  update: (bytes: Uint8Array) => void;
  digestHex: () => string;
}

export function createSha256(): Sha256Stream {
  const hash = sha256.create();
  return {
    update: (bytes) => {
      hash.update(bytes);
    },
    digestHex: () => bytesToHex(hash.digest()),
  };
}
