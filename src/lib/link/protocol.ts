import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

import type { ClipRecord } from '../types';
import { CONFIRM_WORDS } from './words';

/**
 * ClipKeep device linking, protocol v1 — the pure core.
 *
 * This file is deliberately free of React Native, Expo and
 * storage imports: the same code the app runs is transpiled
 * and asserted by scripts/link-test.mjs in CI, including the
 * shared test vectors the Mac client asserts on its side
 * (docs/DEVICE-LINKING.md carries the full spec; this header
 * is the short version).
 *
 * Shape of a link session:
 *  - Discovery is Bonjour `_clipkeep._tcp` (native module);
 *    transport is one TCP connection. The listener is role A
 *    (the code shower when pairing), the connector is role B
 *    (the code enterer). Roles are fixed for the session —
 *    the transcript, frame nonces and confirm words all
 *    depend on them, never on platform.
 *  - Hello exchange: each side sends one length-prefixed
 *    plaintext JSON frame {t:'hello'|'helloAck', v, deviceId,
 *    name, plat, idPub, ephPub, nonce}. Everything after the
 *    hello is a length-prefixed ChaCha20-Poly1305 frame.
 *  - Session key: X25519 ECDH over ephemeral keys, HKDF-
 *    SHA256 with the transcript as salt. The transcript binds
 *    both long-term identity keys, both ephemerals and both
 *    nonces, so a relay that swaps any of them changes the
 *    confirm words on the two screens.
 *  - Pairing: B proves it saw the 8-character code with an
 *    HMAC over the transcript (the code itself never crosses
 *    the wire), both screens show four confirm words, and
 *    each side sends an Ed25519 signature over the transcript
 *    once its user confirms. Only then is the peer pinned.
 *    The confirmation step is non-negotiable — it is what
 *    defeats a LAN man-in-the-middle (KDE Connect model;
 *    SPAKE2 has no maintained Swift↔JS interop pair).
 *  - Reconnect: a pinned peer skips the code and proves its
 *    pinned identity with the same transcript signature,
 *    mutually.
 *  - Sync: digest / want / records / blobWant / blob / done
 *    over schema:1 records, last-writer-wins by updatedAt
 *    with a deterministic hash tie-break. Protected records
 *    travel as their sealed envelopes, verbatim; the vault
 *    passphrase never crosses the link.
 */

export const LINK_VERSION = 1;
export const LINK_SERVICE_TYPE = '_clipkeep._tcp';
/** The port the listener tries first, so the manual-IP
 *  fallback has a number to show. If it is taken the listener
 *  falls back to an ephemeral port and the UI shows that. */
export const LINK_DEFAULT_PORT = 47831;
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
export const CODE_TTL_MS = 5 * 60 * 1000;
export const CODE_MAX_ATTEMPTS = 3;
export const CONFIRM_TIMEOUT_MS = 60 * 1000;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const BLOB_CHUNK_BYTES = 256 * 1024;
export const RECORDS_BATCH_MAX = 50;

const TRANSCRIPT_LABEL = 'clipkeep-link-v1';
const SESSION_INFO = 'clipkeep-link-session';
const CODE_LABEL = 'clipkeep-code:';

// MARK: - Base64 (standard alphabet, padded — the wire spelling)

/** Hand-rolled, like protected-crypto's, so the wire spelling
 *  never depends on a runtime polyfill. Kept local so this
 *  module stays importable from plain Node in the link test. */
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
    if (a < 0 || b < 0) throw new Error('Invalid base64.');
    out.push(((a << 2) | (b >> 4)) & 0xff);
    if (c >= 0) out.push((((b & 0x0f) << 4) | (c >> 2)) & 0xff);
    if (d >= 0) out.push((((c & 0x03) << 6) | d) & 0xff);
  }
  return new Uint8Array(out);
}

/** Constant-time equality for proofs and signatures' inputs.
 *  Lengths are not secret here (fixed-size digests), so an
 *  early length exit leaks nothing. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

// MARK: - Pairing code

/** Mint a pairing code from caller-supplied randomness (the
 *  platform CSPRNG in the app, fixed bytes in tests).
 *  Rejection sampling keeps every symbol equally likely:
 *  248 is the largest multiple of 31 that fits in a byte. */
export function generateCode(random: (count: number) => Uint8Array): string {
  let code = '';
  while (code.length < CODE_LENGTH) {
    for (const byte of random(CODE_LENGTH * 2)) {
      if (byte >= 248) continue;
      code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      if (code.length === CODE_LENGTH) break;
    }
  }
  return code;
}

/** Display form: XXXX-XXXX. */
export function formatCode(code: string): string {
  const clean = normalizeCode(code);
  return clean.length === CODE_LENGTH ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/** The canonical code a proof is computed over: uppercase,
 *  separators and spaces stripped, look-alikes folded
 *  (0→O is not in the alphabet, so 0 reads as the letter the
 *  alphabet also excludes — fold 0→Q? No: the alphabet has
 *  neither O nor 0 nor 1 nor I nor L, so a typed 0/1/I/L is
 *  a misread of Q/7/J/T respectively only by guesswork.
 *  Folding guesses would accept codes the shower never
 *  showed; instead those characters simply fail validation
 *  and the UI says to check the code. Only case and
 *  separators are forgiven.) */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidCode(raw: string): boolean {
  const clean = normalizeCode(raw);
  return (
    clean.length === CODE_LENGTH &&
    [...clean].every((ch) => CODE_ALPHABET.includes(ch))
  );
}

/** The QR / deep-link payload a code travels in when it is
 *  scanned instead of typed. */
export function codeLinkUrl(code: string, deviceId: string): string {
  return `clipkeep://link?code=${formatCode(code)}&id=${deviceId}`;
}

export function parseCodeLink(url: string): { code: string; deviceId: string | null } | null {
  const match = /^clipkeep:\/\/link\?(.*)$/.exec(url.trim());
  if (!match) return null;
  const params = new Map<string, string>();
  for (const pair of match[1].split('&')) {
    const eq = pair.indexOf('=');
    if (eq > 0) params.set(pair.slice(0, eq), decodeURIComponent(pair.slice(eq + 1)));
  }
  const code = params.get('code') ?? '';
  if (!isValidCode(code)) return null;
  return { code: normalizeCode(code), deviceId: params.get('id') ?? null };
}

// MARK: - Identity

export interface LinkIdentity {
  /** Ed25519 secret seed (32 bytes). Stored in SecureStore;
   *  never leaves the device. */
  secretKey: Uint8Array;
  publicKey: Uint8Array;
  /** First 16 hex of SHA-256(publicKey) — the discovery TXT
   *  id and the pinned-peer key. */
  deviceId: string;
}

export function identityFromSecret(secretKey: Uint8Array): LinkIdentity {
  const publicKey = ed25519.getPublicKey(secretKey);
  return { secretKey, publicKey, deviceId: deviceIdForPublicKey(publicKey) };
}

export function deviceIdForPublicKey(publicKey: Uint8Array): string {
  return bytesToHex(sha256(publicKey)).slice(0, 16);
}

export function signTranscript(secretKey: Uint8Array, transcript: Uint8Array): Uint8Array {
  return ed25519.sign(transcript, secretKey);
}

export function verifyTranscript(
  signature: Uint8Array,
  transcript: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  try {
    return ed25519.verify(signature, transcript, publicKey);
  } catch {
    return false;
  }
}

// MARK: - Hello, transcript, session

export type LinkPlatform = 'mac' | 'android' | 'ios' | 'web';

export interface Hello {
  t: 'hello' | 'helloAck';
  v: number;
  deviceId: string;
  name: string;
  plat: LinkPlatform;
  /** Base64 Ed25519 identity public key (32 bytes). */
  idPub: string;
  /** Base64 X25519 ephemeral public key (32 bytes). */
  ephPub: string;
  /** Base64 random nonce (16 bytes). */
  nonce: string;
}

export function isHello(value: unknown): value is Hello {
  if (typeof value !== 'object' || value === null) return false;
  const h = value as Record<string, unknown>;
  if (h.t !== 'hello' && h.t !== 'helloAck') return false;
  if (typeof h.v !== 'number') return false;
  if (typeof h.deviceId !== 'string' || !/^[a-f0-9]{16}$/.test(h.deviceId)) return false;
  if (typeof h.name !== 'string' || h.name.length === 0 || h.name.length > 80) return false;
  if (h.plat !== 'mac' && h.plat !== 'android' && h.plat !== 'ios' && h.plat !== 'web') {
    return false;
  }
  try {
    if (typeof h.idPub !== 'string' || base64ToBytes(h.idPub).length !== 32) return false;
    if (typeof h.ephPub !== 'string' || base64ToBytes(h.ephPub).length !== 32) return false;
    if (typeof h.nonce !== 'string' || base64ToBytes(h.nonce).length !== 16) return false;
  } catch {
    return false;
  }
  // The claimed deviceId must be the identity key's own id —
  // a peer cannot borrow another device's discovery identity.
  return deviceIdForPublicKey(base64ToBytes(h.idPub as string)) === h.deviceId;
}

/** SHA256("clipkeep-link-v1" ‖ A.idPub ‖ B.idPub ‖ A.ephPub ‖
 *  B.ephPub ‖ A.nonce ‖ B.nonce), A = listener/code shower,
 *  B = connector/code enterer. Raw bytes, no separators —
 *  every field after the label is fixed-length. */
export function computeTranscript(helloA: Hello, helloB: Hello): Uint8Array {
  return sha256(
    concatBytes(
      utf8ToBytes(TRANSCRIPT_LABEL),
      base64ToBytes(helloA.idPub),
      base64ToBytes(helloB.idPub),
      base64ToBytes(helloA.ephPub),
      base64ToBytes(helloB.ephPub),
      base64ToBytes(helloA.nonce),
      base64ToBytes(helloB.nonce),
    ),
  );
}

export interface SessionKeys {
  transcript: Uint8Array;
  sessionKey: Uint8Array;
  confirmWords: string[];
}

/** Derive the session from both hellos and this side's
 *  ephemeral secret. Both sides derive the identical key and
 *  words; a relay that substituted keys or nonces makes the
 *  words differ between the screens. */
export function deriveSession(
  helloA: Hello,
  helloB: Hello,
  ownEphemeralSecret: Uint8Array,
  role: 'A' | 'B',
): SessionKeys {
  const transcript = computeTranscript(helloA, helloB);
  const peerEphPub = base64ToBytes(role === 'A' ? helloB.ephPub : helloA.ephPub);
  const shared = x25519.getSharedSecret(ownEphemeralSecret, peerEphPub);
  const sessionKey = hkdf(sha256, shared, transcript, utf8ToBytes(SESSION_INFO), 32);
  return { transcript, sessionKey, confirmWords: confirmWordsFor(transcript) };
}

export function confirmWordsFor(transcript: Uint8Array): string[] {
  return [0, 1, 2, 3].map((i) => CONFIRM_WORDS[transcript[i]]);
}

/** HMAC-SHA256(key = SHA256("clipkeep-code:" + code),
 *  msg = transcript). The code itself never crosses the wire;
 *  an eavesdropper who captures a proof can test code guesses
 *  offline, which is why codes are single-use, five-minute
 *  and burned after three failed attempts — and why pinning
 *  still needs the confirm-words step on both screens. */
export function codeProof(code: string, transcript: Uint8Array): Uint8Array {
  const key = sha256(utf8ToBytes(CODE_LABEL + normalizeCode(code)));
  return hmac(sha256, key, transcript);
}

export function verifyCodeProof(
  code: string,
  transcript: Uint8Array,
  proof: Uint8Array,
): boolean {
  return bytesEqual(codeProof(code, transcript), proof);
}

// MARK: - Framing

/** One direction of the encrypted frame stream. Nonce =
 *  4-byte direction tag (1 for A→B, 2 for B→A) + 8-byte
 *  big-endian counter, starting at 0. AAD = transcript, so a
 *  frame replayed into another session fails authentication
 *  even before the counter is considered. Counters are
 *  checked strictly on receipt: a replayed or reordered
 *  frame is a protocol error, not a duplicate to absorb. */
export class FrameCipher {
  private sendCounter = 0;
  private receiveCounter = 0;

  constructor(
    private readonly sessionKey: Uint8Array,
    private readonly transcript: Uint8Array,
    private readonly role: 'A' | 'B',
  ) {}

  private nonce(directionTag: number, counter: number): Uint8Array {
    const nonce = new Uint8Array(12);
    const view = new DataView(nonce.buffer);
    view.setUint32(0, directionTag, false);
    view.setBigUint64(4, BigInt(counter), false);
    return nonce;
  }

  /** Seal one JSON message into a length-prefixed frame. */
  seal(message: unknown): Uint8Array {
    const plaintext = utf8ToBytes(JSON.stringify(message));
    if (plaintext.length + 16 > MAX_FRAME_BYTES) {
      throw new Error('Link frame too large.');
    }
    const tag = this.role === 'A' ? 1 : 2;
    const ciphertext = chacha20poly1305(
      this.sessionKey,
      this.nonce(tag, this.sendCounter),
      this.transcript,
    ).encrypt(plaintext);
    this.sendCounter += 1;
    return lengthPrefixed(ciphertext);
  }

  /** Open one ciphertext payload (length prefix already
   *  stripped by FrameReader). Throws on any authentication
   *  or counter failure — the caller closes the session. */
  open(ciphertext: Uint8Array): unknown {
    const tag = this.role === 'A' ? 2 : 1;
    const plaintext = chacha20poly1305(
      this.sessionKey,
      this.nonce(tag, this.receiveCounter),
      this.transcript,
    ).decrypt(ciphertext);
    this.receiveCounter += 1;
    return JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
  }
}

/** 4-byte big-endian length + payload — the one framing both
 *  the plaintext hello and the encrypted frames use. */
export function lengthPrefixed(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + payload.length);
  new DataView(frame.buffer).setUint32(0, payload.length, false);
  frame.set(payload, 4);
  return frame;
}

export function plaintextFrame(message: unknown): Uint8Array {
  return lengthPrefixed(utf8ToBytes(JSON.stringify(message)));
}

/** Incremental frame splitter for the TCP byte stream.
 *  Feed chunks as they arrive; each complete frame's payload
 *  is returned in order. A length prefix over the cap is a
 *  protocol error (the peer is not speaking v1, or is
 *  hostile) and throws. */
export class FrameReader {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const frames: Uint8Array[] = [];
    for (;;) {
      if (this.buffer.length < 4) break;
      const length = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset,
        4,
      ).getUint32(0, false);
      if (length > MAX_FRAME_BYTES) {
        throw new Error('Link frame exceeds the 1 MiB cap.');
      }
      if (this.buffer.length < 4 + length) break;
      frames.push(this.buffer.slice(4, 4 + length));
      this.buffer = this.buffer.slice(4 + length);
    }
    return frames;
  }
}

// MARK: - Code gate (the shower's side of pairing)

export type CodeGateResult = 'ok' | 'wrong' | 'expired' | 'burned' | 'consumed';

/**
 * The shower's one live code: single-use, five-minute expiry,
 * burned after three failed proofs. Pure and clock-injected
 * so the link test can walk every transition. One gate per
 * shown code; a correct proof consumes it immediately (the
 * confirm-words step that follows cannot be re-entered with
 * the same code by a second device).
 */
export class CodeGate {
  private attempts = 0;
  private consumed = false;
  private burned = false;

  constructor(
    readonly code: string,
    readonly expiresAt: number,
  ) {}

  static mint(random: (count: number) => Uint8Array, now: number): CodeGate {
    return new CodeGate(generateCode(random), now + CODE_TTL_MS);
  }

  get attemptsLeft(): number {
    return Math.max(0, CODE_MAX_ATTEMPTS - this.attempts);
  }

  get isLive(): boolean {
    return !this.consumed && !this.burned;
  }

  status(now: number): 'live' | 'expired' | 'burned' | 'consumed' {
    if (this.consumed) return 'consumed';
    if (this.burned) return 'burned';
    if (now >= this.expiresAt) return 'expired';
    return 'live';
  }

  /** Check a proof from the enterer. A wrong proof counts
   *  toward the burn limit; the third failure burns the code
   *  even if a later proof would have been right. */
  check(proof: Uint8Array, transcript: Uint8Array, now: number): CodeGateResult {
    if (this.consumed) return 'consumed';
    if (this.burned) return 'burned';
    if (now >= this.expiresAt) return 'expired';
    if (verifyCodeProof(this.code, transcript, proof)) {
      this.consumed = true;
      return 'ok';
    }
    this.attempts += 1;
    if (this.attempts >= CODE_MAX_ATTEMPTS) {
      this.burned = true;
      return 'burned';
    }
    return 'wrong';
  }

  /** Burn without a proof check — user cancelled, rejected
   *  the confirm words, or the confirm step timed out. */
  burn(): void {
    this.burned = true;
  }
}

// MARK: - Pairing flow state machine

export type PairingPhase =
  | 'idle'
  | 'showingCode'
  | 'connecting'
  | 'awaitingProof'
  | 'confirmWords'
  | 'paired'
  | 'failed';

export type PairingFailure =
  | 'wrongCode'
  | 'expired'
  | 'burned'
  | 'rejected'
  | 'timeout'
  | 'offline'
  | 'notPaired'
  | 'protocol'
  | 'cancelled';

/**
 * The pairing conversation as a pure state machine, shared
 * by both roles. The engine drives it with network/user
 * events; the UI renders from it; the link test walks it.
 * Illegal transitions throw — a pairing that reaches
 * 'paired' without passing through 'confirmWords' on this
 * side is a bug, not a state.
 */
export class PairingFlow {
  phase: PairingPhase = 'idle';
  failure: PairingFailure | null = null;
  peerName: string | null = null;
  words: string[] = [];
  localConfirmed = false;
  peerConfirmed = false;

  private move(next: PairingPhase, from: PairingPhase[]): void {
    if (!from.includes(this.phase)) {
      throw new Error(`Pairing: ${this.phase} -> ${next} is not a legal transition.`);
    }
    this.phase = next;
  }

  showCode(): void {
    this.move('showingCode', ['idle', 'failed']);
    this.failure = null;
    this.localConfirmed = false;
    this.peerConfirmed = false;
  }

  connect(): void {
    this.move('connecting', ['idle', 'failed']);
    this.failure = null;
    this.localConfirmed = false;
    this.peerConfirmed = false;
  }

  /** Hello exchanged; waiting for the code proof (shower) or
   *  its verdict (enterer). */
  helloExchanged(peerName: string): void {
    this.move('awaitingProof', ['showingCode', 'connecting']);
    this.peerName = peerName;
  }

  /** Proof accepted on both sides' view: show the words. */
  proofAccepted(words: string[]): void {
    this.move('confirmWords', ['awaitingProof']);
    this.words = words;
  }

  confirmLocal(): void {
    if (this.phase !== 'confirmWords') {
      throw new Error('Pairing: local confirm outside the confirm step.');
    }
    this.localConfirmed = true;
    this.maybePaired();
  }

  confirmPeer(): void {
    if (this.phase !== 'confirmWords') {
      throw new Error('Pairing: peer confirm outside the confirm step.');
    }
    this.peerConfirmed = true;
    this.maybePaired();
  }

  private maybePaired(): void {
    if (this.localConfirmed && this.peerConfirmed) this.phase = 'paired';
  }

  fail(reason: PairingFailure): void {
    if (this.phase === 'paired') return;
    this.phase = 'failed';
    this.failure = reason;
  }

  reset(): void {
    this.phase = 'idle';
    this.failure = null;
    this.peerName = null;
    this.words = [];
    this.localConfirmed = false;
    this.peerConfirmed = false;
  }
}

// MARK: - Sync digest and last-writer-wins

export interface DigestEntry {
  id: string;
  updatedAt: number;
  deleted: boolean;
  /** Hex SHA-256 of the record's canonical JSON. */
  hash: string;
}

/** Canonical JSON for hashing: object keys sorted at every
 *  depth, no whitespace, arrays in order, numbers in
 *  shortest round-trip form (integers without a decimal
 *  point). Every client implements exactly this — the hash
 *  is the LWW tie-break, so two spellings of one record must
 *  not hash differently. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

export function recordHash(record: ClipRecord): string {
  return bytesToHex(sha256(utf8ToBytes(canonicalJson(record))));
}

export function digestOf(records: Iterable<ClipRecord>): DigestEntry[] {
  const entries: DigestEntry[] = [];
  for (const record of records) {
    entries.push({
      id: record.id,
      updatedAt: record.updatedAt,
      deleted: record.deleted,
      hash: recordHash(record),
    });
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return entries;
}

/** Does `candidate` beat `current` for the same id? Newer
 *  updatedAt wins; a tie goes to the higher record hash, so
 *  both sides pick the same winner without talking. A
 *  tombstone is an ordinary record here — deletes propagate
 *  and never resurrect, because the tombstone's updatedAt
 *  is the delete time. */
export function recordWins(
  candidate: { updatedAt: number; hash: string },
  current: { updatedAt: number; hash: string },
): boolean {
  if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }
  return candidate.hash > current.hash;
}

/** The ids to ask the peer for: records the peer has that
 *  are missing locally, or that beat the local version. */
export function computeWant(
  localDigest: DigestEntry[],
  peerDigest: DigestEntry[],
): string[] {
  const local = new Map(localDigest.map((entry) => [entry.id, entry]));
  const want: string[] = [];
  for (const entry of peerDigest) {
    const mine = local.get(entry.id);
    if (!mine || recordWins(entry, mine)) want.push(entry.id);
  }
  return want;
}

// MARK: - Record validation (receiving side)

const RECORD_KINDS = ['text', 'link', 'image', 'file', 'color'];
const RECORD_KEYS = [
  'schema', 'id', 'kind', 'text', 'linkTitle', 'image', 'ocrText', 'file',
  'protected', 'sourceApp', 'sourceId', 'createdAt', 'updatedAt', 'pinned',
  'isSnippet', 'board', 'origin', 'deleted',
];

/** A received record must be a schema:1 clip record and
 *  nothing else — the same shape rules the cloud push
 *  validation enforces (contract/schema.json), because a
 *  linked peer is trusted with the library, not with
 *  arbitrary payloads into the store. In particular a
 *  protected record carrying plaintext content keys is
 *  rejected outright: sealed means sealed. */
export function isLinkRecord(value: unknown): value is ClipRecord {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  if (!Object.keys(c).every((k) => RECORD_KEYS.includes(k))) return false;
  if (c.schema !== 1) return false;
  if (typeof c.id !== 'string' || c.id.length === 0 || c.id.length > 128) return false;
  if (typeof c.kind !== 'string' || !RECORD_KINDS.includes(c.kind)) return false;
  if (typeof c.createdAt !== 'number' || !Number.isFinite(c.createdAt)) return false;
  if (typeof c.updatedAt !== 'number' || !Number.isFinite(c.updatedAt)) return false;
  if (typeof c.pinned !== 'boolean' || typeof c.deleted !== 'boolean') return false;
  if (c.isSnippet !== undefined && typeof c.isSnippet !== 'boolean') return false;
  if (!(c.board === null || typeof c.board === 'string')) return false;
  if (c.text !== undefined && typeof c.text !== 'string') return false;
  if (c.linkTitle !== undefined && typeof c.linkTitle !== 'string') return false;
  if (c.ocrText !== undefined && typeof c.ocrText !== 'string') return false;
  if (c.sourceApp !== undefined && typeof c.sourceApp !== 'string') return false;
  if (c.sourceId !== undefined && c.sourceId !== null && typeof c.sourceId !== 'string') {
    return false;
  }
  const origin = c.origin as Record<string, unknown> | null;
  if (typeof origin !== 'object' || origin === null) return false;
  if (typeof origin.deviceId !== 'string' || typeof origin.platform !== 'string') return false;
  if (c.image !== undefined) {
    const image = c.image as Record<string, unknown> | null;
    if (typeof image !== 'object' || image === null) return false;
    if (typeof image.file !== 'string' || typeof image.sha256 !== 'string') return false;
    if (!/^[a-f0-9]{64}$/.test(image.sha256)) return false;
  }
  if (c.file !== undefined) {
    const file = c.file as Record<string, unknown> | null;
    if (typeof file !== 'object' || file === null) return false;
    if (typeof file.name !== 'string' || typeof file.size !== 'number') return false;
    if (typeof file.bytesSynced !== 'boolean') return false;
  }
  if (c.protected !== undefined) {
    const p = c.protected as Record<string, unknown> | null;
    if (typeof p !== 'object' || p === null) return false;
    if (p.v !== 1) return false;
    if (p.room !== 'sensitive' && p.room !== 'private') return false;
    if (typeof p.kdfSalt !== 'string' || typeof p.nonce !== 'string' || typeof p.ct !== 'string') {
      return false;
    }
    if (!Number.isInteger(p.iter) || (p.iter as number) <= 0) return false;
    if (c.deleted) return false;
    if (
      c.text !== undefined || c.linkTitle !== undefined || c.image !== undefined ||
      c.ocrText !== undefined || c.file !== undefined || c.board !== null
    ) {
      return false;
    }
    if (p.blob !== undefined) {
      const blob = p.blob as Record<string, unknown> | null;
      if (typeof blob !== 'object' || blob === null) return false;
      if (typeof blob.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(blob.sha256)) return false;
      if (typeof blob.ext !== 'string' || typeof blob.size !== 'number') return false;
      if (typeof blob.nonce !== 'string') return false;
      if (
        blob.chunkSize !== undefined &&
        (!Number.isInteger(blob.chunkSize) || (blob.chunkSize as number) <= 0)
      ) {
        return false;
      }
    }
  }
  return true;
}
