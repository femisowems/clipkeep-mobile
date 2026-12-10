#!/usr/bin/env node
/**
 * Sync contract tests: pin this client against the backend's record
 * schema (contract/schema.json, mirrored from the backend repo's
 * lambda/shared.ts + lambda/push.ts validation). The Mac speaks the
 * same schema (SyncClipRecord in its main.swift); this suite is the
 * tripwire that fails CI the day any side of the contract drifts:
 *
 *  1. Every fixture record passes a port of the backend's push
 *     validation (isClipRecord + nested shapes + the byte cap).
 *  2. An oversized record really does exceed the pinned byte cap.
 *  3. src/lib/types.ts ClipRecord declares exactly the contract's
 *     key set; StoredClip adds exactly the two server fields.
 *  4. The push serializer in src/lib/api.ts strips exactly those
 *     two server fields — nothing else leaves the wire shape.
 *
 * Zero dependencies; run with `npm run test:contract`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(readFileSync(join(root, 'contract/schema.json'), 'utf8'));
const fixtures = JSON.parse(readFileSync(join(root, 'contract/fixtures.json'), 'utf8'));

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const sameSet = (a, b) =>
  a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

/** Port of the backend push handler's isClipRecord, extended with
 *  the nested-shape rules the shared type declares. */
function isClipRecord(c) {
  if (typeof c !== 'object' || c === null) return false;
  if (c.schema !== 1) return false;
  if (typeof c.id !== 'string' || c.id.length === 0) return false;
  if (!schema.kinds.includes(c.kind)) return false;
  if (typeof c.createdAt !== 'number' || typeof c.updatedAt !== 'number') return false;
  if (typeof c.pinned !== 'boolean' || typeof c.deleted !== 'boolean') return false;
  if (c.isSnippet !== undefined && typeof c.isSnippet !== 'boolean') return false;
  if (!(c.board === null || typeof c.board === 'string')) return false;
  if (typeof c.origin !== 'object' || c.origin === null) return false;
  if (!sameSet(Object.keys(c.origin), schema.originKeys)) return false;
  if (c.image !== undefined) {
    if (typeof c.image !== 'object' || c.image === null) return false;
    const keys = Object.keys(c.image);
    if (!keys.every((k) => schema.imageKeys.includes(k))) return false;
    if (typeof c.image.file !== 'string' || typeof c.image.sha256 !== 'string') return false;
  }
  if (c.file !== undefined) {
    if (typeof c.file !== 'object' || c.file === null) return false;
    if (!sameSet(Object.keys(c.file), schema.fileKeys)) return false;
    if (typeof c.file.name !== 'string' || typeof c.file.size !== 'number') return false;
    if (typeof c.file.bytesSynced !== 'boolean') return false;
  }
  if (c.protected !== undefined) {
    // The Protected-rooms envelope (Dec 10, 2026): the backend
    // stores it verbatim and reads none of it; the shape rules
    // are the clients' contract with each other.
    const p = c.protected;
    if (typeof p !== 'object' || p === null) return false;
    if (!Object.keys(p).every((k) => schema.protectedKeys.includes(k))) return false;
    if (p.v !== 1) return false;
    if (!schema.protectedRooms.includes(p.room)) return false;
    if (typeof p.kdfSalt !== 'string' || typeof p.nonce !== 'string' || typeof p.ct !== 'string') return false;
    if (!Number.isInteger(p.iter) || p.iter <= 0) return false;
    if (Buffer.from(p.kdfSalt, 'base64').length !== 16) return false;
    if (Buffer.from(p.nonce, 'base64').length !== 12) return false;
    // A sealed record carries NO content keys — the content is
    // inside the ciphertext or it is a leak.
    if (c.text !== undefined || c.linkTitle !== undefined || c.image !== undefined ||
        c.ocrText !== undefined || c.file !== undefined) return false;
    if (c.board !== null) return false;
    if (c.deleted) return false;
    if (p.blob !== undefined) {
      if (typeof p.blob !== 'object' || p.blob === null) return false;
      if (!Object.keys(p.blob).every((k) => schema.protectedBlobKeys.includes(k))) return false;
      if (!schema.protectedBlobRequiredKeys.every((k) => k in p.blob)) return false;
      if (!/^[a-f0-9]{64}$/.test(p.blob.sha256)) return false;
      if (typeof p.blob.ext !== 'string' || typeof p.blob.size !== 'number') return false;
      if (Buffer.from(p.blob.nonce, 'base64').length !== 12) return false;
      if (p.blob.chunkSize !== undefined &&
          (!Number.isInteger(p.blob.chunkSize) || p.blob.chunkSize <= 0)) return false;
      // A Private-media blob is always ext 'bin' + chunked;
      // the true name/extension never reach the wire.
      if (p.blob.ext === schema.privateMedia.blobExt && p.blob.chunkSize === undefined) return false;
      if (p.blob.size > schema.privateMedia.maxCiphertextBytes) return false;
    }
  }
  // No keys beyond the contract, ever.
  if (!Object.keys(c).every((k) => schema.recordKeys.includes(k))) return false;
  return true;
}

console.log('fixtures vs backend push validation');
check('fixture count covers every kind', schema.kinds.every((k) => fixtures.some((f) => f.kind === k)));
check('fixtures include a tombstone', fixtures.some((f) => f.deleted === true));
check('fixtures include a pinned + boarded record', fixtures.some((f) => f.pinned && f.board));
check('fixtures include a snippet record', fixtures.some((f) => f.isSnippet === true));
check(
  'fixtures include protected records for both rooms',
  schema.protectedRooms.every((room) => fixtures.some((f) => f.protected?.room === room)),
);
check(
  'fixtures include a protected record with a sealed blob',
  fixtures.some((f) => f.protected?.blob !== undefined),
);
check(
  'fixtures include Private-media records (kind file, bin chunked blob)',
  fixtures.filter(
    (f) => f.kind === schema.privateMedia.wireKind && f.protected?.blob?.ext === 'bin',
  ).length >= 2,
);
check(
  'a kind video record is rejected (closed kind set — media rides as file)',
  !isClipRecord({ ...fixtures[0], kind: 'video' }),
);
check(
  'a protected record with plaintext content keys is rejected',
  !isClipRecord({ ...fixtures.find((f) => f.protected), text: 'leak' }),
);
check(
  'a protected tombstone (envelope on a delete) is rejected',
  !isClipRecord({ ...fixtures.find((f) => f.protected), deleted: true }),
);
check(
  'a non-boolean isSnippet is rejected',
  !isClipRecord({ ...fixtures[0], isSnippet: 'yes' }),
);
for (const f of fixtures) {
  check(`fixture ${f.kind} (${f.id.slice(0, 8)}) is a valid record`, isClipRecord(f));
  check(
    `fixture ${f.kind} is under the ${schema.pushRules.maxRecordBytes}-byte cap`,
    Buffer.byteLength(JSON.stringify(f), 'utf8') <= schema.pushRules.maxRecordBytes,
  );
}
const oversized = { ...fixtures[0], id: 'oversized', text: 'x'.repeat(schema.pushRules.maxRecordBytes) };
check(
  'an oversized record exceeds the pinned cap (the backend rejects it per-item)',
  Buffer.byteLength(JSON.stringify(oversized), 'utf8') > schema.pushRules.maxRecordBytes,
);
check(
  `batch cap pinned at ${schema.pushRules.maxBatch}`,
  Number.isInteger(schema.pushRules.maxBatch) && schema.pushRules.maxBatch > 0,
);

console.log('mobile types vs contract');
const types = readFileSync(join(root, 'src/lib/types.ts'), 'utf8');
function interfaceKeys(source, name) {
  const start = source.indexOf(`interface ${name} {`);
  if (start < 0) return null;
  const end = source.indexOf('\n}', start);
  const block = source.slice(start, end);
  return [...block.matchAll(/^\s{2}([A-Za-z]+)[?:]/gm)].map((m) => m[1]);
}
const clipKeys = interfaceKeys(types, 'ClipRecord');
check('types.ts ClipRecord keys == contract keys', clipKeys !== null && sameSet(clipKeys, schema.recordKeys),
  clipKeys ? `types: ${clipKeys.join(',')}` : 'interface not found');
const storedBlock = types.slice(types.indexOf('interface StoredClip'), types.indexOf('\n}', types.indexOf('interface StoredClip')));
check(
  'StoredClip = ClipRecord + exactly the server fields',
  storedBlock.includes('extends ClipRecord') &&
    schema.storedExtraKeys.every((k) => new RegExp(`^\\s{2}${k}:`, 'm').test(storedBlock)),
);

const contentKeys = interfaceKeys(types, 'ProtectedContent');
check('types.ts ProtectedContent keys == contract keys',
  contentKeys !== null && sameSet(contentKeys, schema.protectedContentKeys),
  contentKeys ? `types: ${contentKeys.join(',')}` : 'interface not found');
check('types.ts blob descriptor carries optional chunkSize', /chunkSize\?: number/.test(types));

console.log('push serializer vs contract');
const api = readFileSync(join(root, 'src/lib/api.ts'), 'utf8');
check(
  'api.ts push strips exactly rev + serverUpdatedAt',
  /\{\s*rev:\s*_rev,\s*serverUpdatedAt:\s*_srv,\s*\.\.\.rest\s*\}/.test(api),
);

console.log('protected envelope crypto vector');
const { pbkdf2 } = await import('@noble/hashes/pbkdf2.js');
const { sha256 } = await import('@noble/hashes/sha2.js');
const { gcm } = await import('@noble/ciphers/aes.js');
const { utf8ToBytes, bytesToHex } = await import('@noble/hashes/utils.js');
const vector = schema.protectedVector;
const vectorKey = pbkdf2(
  sha256,
  utf8ToBytes(vector.passphrase),
  Buffer.from(vector.kdfSaltBase64, 'base64'),
  { c: vector.iter, dkLen: 32 },
);
check('PBKDF2-HMAC-SHA256 derives the pinned key', bytesToHex(vectorKey) === vector.keyHex);
const vectorCt = gcm(vectorKey, Buffer.from(vector.nonceBase64, 'base64')).encrypt(
  utf8ToBytes(vector.plaintextJson),
);
check(
  'AES-256-GCM seals the pinned plaintext to the pinned ciphertext',
  Buffer.from(vectorCt).toString('base64') === vector.ctBase64,
);
const sensitiveFixture = fixtures.find((f) => f.protected?.room === 'sensitive');
const opened = JSON.parse(
  new TextDecoder().decode(
    gcm(vectorKey, Buffer.from(sensitiveFixture.protected.nonce, 'base64')).decrypt(
      Buffer.from(sensitiveFixture.protected.ct, 'base64'),
    ),
  ),
);
check('the sensitive fixture opens to {"text":"hunter2"}', opened.text === 'hunter2');
const privateFixture = fixtures.find((f) => f.protected?.room === 'private');
const openedPrivate = JSON.parse(
  new TextDecoder().decode(
    gcm(vectorKey, Buffer.from(privateFixture.protected.nonce, 'base64')).decrypt(
      Buffer.from(privateFixture.protected.ct, 'base64'),
    ),
  ),
);
check(
  'the private fixture opens to its image content',
  openedPrivate.image?.file === 'phone-0123abcd.png' &&
    /^[a-f0-9]{64}$/.test(openedPrivate.image?.sha256 ?? ''),
);
let wrongKeyRejected = false;
try {
  gcm(new Uint8Array(32).fill(9), Buffer.from(sensitiveFixture.protected.nonce, 'base64')).decrypt(
    Buffer.from(sensitiveFixture.protected.ct, 'base64'),
  );
} catch {
  wrongKeyRejected = true;
}
check('a wrong key cannot open an envelope (GCM tag)', wrongKeyRejected);

console.log('private media chunked blob vector');
const mediaVector = schema.privateMedia.vector;
function chunkNonce(base, index) {
  const nonce = new Uint8Array(base);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  view.setUint32(8, (view.getUint32(8, false) ^ index) >>> 0, false);
  return nonce;
}
{
  const plain = utf8ToBytes(mediaVector.plaintextUtf8);
  const baseNonce = Buffer.from(mediaVector.baseNonceBase64, 'base64');
  const parts = [];
  const chunks = Math.max(1, Math.ceil(plain.length / mediaVector.chunkSize));
  for (let i = 0; i < chunks; i += 1) {
    parts.push(
      Buffer.from(
        gcm(vectorKey, chunkNonce(baseNonce, i)).encrypt(
          plain.slice(i * mediaVector.chunkSize, (i + 1) * mediaVector.chunkSize),
        ),
      ),
    );
  }
  const cipher = Buffer.concat(parts);
  check('chunked sealing reproduces the pinned ciphertext',
    cipher.toString('hex') === mediaVector.ciphertextHex);
  check('ciphertext sha256 is the blob address',
    bytesToHex(sha256(cipher)) === mediaVector.ciphertextSha256);
  check('plaintext sha256 matches the sealed-content digest',
    bytesToHex(sha256(plain)) === mediaVector.plaintextSha256);
  // And back: chunkwise opening with tag verification.
  const openedParts = [];
  let offset = 0;
  for (let i = 0; i < chunks; i += 1) {
    const plainLength = Math.min(mediaVector.chunkSize, plain.length - i * mediaVector.chunkSize);
    openedParts.push(
      Buffer.from(
        gcm(vectorKey, chunkNonce(baseNonce, i)).decrypt(
          cipher.subarray(offset, offset + plainLength + 16),
        ),
      ),
    );
    offset += plainLength + 16;
  }
  check('chunked opening reproduces the plaintext',
    Buffer.concat(openedParts).toString('utf8') === mediaVector.plaintextUtf8);
}
for (const fixture of fixtures.filter((f) => f.protected?.blob?.ext === 'bin')) {
  const content = JSON.parse(
    new TextDecoder().decode(
      gcm(vectorKey, Buffer.from(fixture.protected.nonce, 'base64')).decrypt(
        Buffer.from(fixture.protected.ct, 'base64'),
      ),
    ),
  );
  const media = content.video ?? content.document;
  const label = content.video ? 'video' : 'document';
  check(`private ${label} fixture seals exactly one true-kind key`,
    (content.video === undefined) !== (content.document === undefined));
  check(`private ${label} content keys are within the contract set`,
    Object.keys(media).every((k) =>
      (content.video ? schema.protectedVideoKeys : schema.protectedDocumentKeys).includes(k)));
  check(`private ${label} blob size == plaintext + per-chunk tags`,
    fixture.protected.blob.size ===
      media.size + Math.ceil(media.size / fixture.protected.blob.chunkSize) * 16);
  check(`private ${label} plaintext size within the sync limit`,
    media.size <= schema.privateMedia.maxPlaintextBytes);
}

if (failures > 0) {
  console.log(`\n${failures} contract check(s) FAILED`);
  process.exit(1);
}
console.log('\nSync contract holds: fixtures, types and serializer all match the backend schema.');
