#!/usr/bin/env node
/**
 * Device-linking protocol tests (v1, Dec 16, 2026).
 *
 * The pure protocol core (src/lib/link/protocol.ts +
 * words.ts) is transpiled with the project's TypeScript and
 * asserted directly — the code under test is the code the
 * app runs, not a port. The fixed-key vectors below are the
 * shared vectors from docs/DEVICE-LINKING.md: the Mac
 * client asserts the identical values in its test suite, so
 * a drift on either side fails CI there or here.
 *
 * Covered: identity/deviceId, transcript, session key,
 * confirm words, code proof, transcript signature, one
 * sealed frame, frame round-trip + tamper + replay, code
 * generation/normalization, the code gate (expiry, burn,
 * single-use), the pairing state machine (both roles,
 * illegal transitions), canonical hashing, digest/want
 * last-writer-wins with tombstones, and record validation
 * (including the sealed-means-sealed rule).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// Transpile the pure core into a scratch dir inside the repo
// (so @noble/* resolves from the project's node_modules),
// rewriting the one relative import to its .mjs twin.
const scratch = mkdtempSync(join(root, '.link-test-'));
let protocol;
let words;
try {
  for (const name of ['words', 'protocol']) {
    const source = readFileSync(join(root, 'src/lib/link', `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(
      join(scratch, `${name}.mjs`),
      outputText.replaceAll("from './words'", "from './words.mjs'"),
    );
  }
  protocol = await import(pathToFileURL(join(scratch, 'protocol.mjs')).href);
  words = await import(pathToFileURL(join(scratch, 'words.mjs')).href);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const {
  base64ToBytes,
  bytesToBase64,
  canonicalJson,
  CodeGate,
  codeLinkUrl,
  codeProof,
  computeTranscript,
  computeWant,
  confirmWordsFor,
  deriveSession,
  deviceIdForPublicKey,
  digestOf,
  formatCode,
  FrameCipher,
  FrameReader,
  generateCode,
  identityFromSecret,
  isHello,
  isLinkRecord,
  isValidCode,
  lengthPrefixed,
  normalizeCode,
  PairingFlow,
  parseCodeLink,
  plaintextFrame,
  recordHash,
  recordWins,
  signTranscript,
  verifyCodeProof,
  verifyTranscript,
} = protocol;
const { CONFIRM_WORDS } = words;

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const fill = (n, v) => new Uint8Array(n).fill(v);

// MARK: - Shared vectors (docs/DEVICE-LINKING.md)
//
// Identity secrets 32×0x11 (A) / 32×0x22 (B), ephemeral
// secrets 32×0x33 (A) / 32×0x44 (B), nonces 16×0x55 (A) /
// 16×0x66 (B), code K7QX-4MNP. A is the listener/code
// shower, B the connector/code enterer.

console.log('shared vectors');
const { ed25519, x25519 } = await import('@noble/curves/ed25519.js');
const idA = identityFromSecret(fill(32, 0x11));
const idB = identityFromSecret(fill(32, 0x22));
check('A identity public key', hex(idA.publicKey) === 'd04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737');
check('B identity public key', hex(idB.publicKey) === 'a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0');
check('A deviceId is first 16 hex of SHA-256(pubkey)', idA.deviceId === '10ba682c8ad13513');
check('B deviceId', idB.deviceId === '1325b850c2871916');
check('deviceIdForPublicKey agrees', deviceIdForPublicKey(idA.publicKey) === idA.deviceId);

const helloA = {
  t: 'helloAck', v: 1, deviceId: idA.deviceId, name: 'Vector Mac', plat: 'mac',
  idPub: bytesToBase64(idA.publicKey),
  ephPub: bytesToBase64(x25519.getPublicKey(fill(32, 0x33))),
  nonce: bytesToBase64(fill(16, 0x55)),
};
const helloB = {
  t: 'hello', v: 1, deviceId: idB.deviceId, name: 'Vector Phone', plat: 'android',
  idPub: bytesToBase64(idB.publicKey),
  ephPub: bytesToBase64(x25519.getPublicKey(fill(32, 0x44))),
  nonce: bytesToBase64(fill(16, 0x66)),
};
check('vector hellos validate', isHello(helloA) && isHello(helloB));
check('a hello borrowing another deviceId is rejected',
  !isHello({ ...helloB, deviceId: idA.deviceId }));

const transcript = computeTranscript(helloA, helloB);
check('transcript',
  hex(transcript) === '56f7feeb90b36d1d735dbaeb99fdc2327ce69d91235c92d6663d8ad8635dbf85');
const sessionA = deriveSession(helloA, helloB, fill(32, 0x33), 'A');
const sessionB = deriveSession(helloA, helloB, fill(32, 0x44), 'B');
check('session key (A derives)',
  hex(sessionA.sessionKey) === '06852748b3254e402f23dd8bd11debe1a193b8f2f4e9eee402f6ea446fbd3a7e');
check('both sides derive the same session key',
  hex(sessionA.sessionKey) === hex(sessionB.sessionKey));
check('confirm words from transcript bytes 86,247,254,235',
  sessionA.confirmWords.join(' ') === 'wagon yardstick fret lathe',
  sessionA.confirmWords.join(' '));
check('confirm words agree on both sides',
  sessionA.confirmWords.join() === sessionB.confirmWords.join());
check('confirmWordsFor agrees', confirmWordsFor(transcript).join() === sessionA.confirmWords.join());

const proof = codeProof('K7QX-4MNP', transcript);
check('codeProof',
  hex(proof) === 'f8b29e261e6540d5673cb0305a35bbf12366d88e2c86dcc07efc3ba0924593bd');
check('codeProof verifies with separators/case forgiven',
  verifyCodeProof('k7qx4mnp', transcript, proof));
check('a wrong code does not verify', !verifyCodeProof('K7QX-4MNQ', transcript, proof));

const sigA = signTranscript(fill(32, 0x11), transcript);
check('transcript signature (A)',
  hex(sigA) === '1365ac904c657057c3d80fa5297e717c22e4a566648f03212a50d3e2d663f6e8299b1a8aa50a74c1ea1baee4c545b943ac08a97385869206fae1e203e10d4b0e');
check('signature verifies under A identity', verifyTranscript(sigA, transcript, idA.publicKey));
check('signature does not verify under B identity', !verifyTranscript(sigA, transcript, idB.publicKey));

// One sealed frame: A→B, counter 0, {"t":"proofOk"}.
const cipherA = new FrameCipher(sessionA.sessionKey, transcript, 'A');
const cipherB = new FrameCipher(sessionB.sessionKey, transcript, 'B');
const frame = cipherA.seal({ t: 'proofOk' });
check('sealed frame is length-prefixed',
  frame.length === 4 + 31 && new DataView(frame.buffer).getUint32(0, false) === 31);
check('sealed frame ciphertext vector',
  hex(frame.slice(4)) === '0e62f1896212cb5cc6c3a42235913e953d92e9130cb1af2ff903d28909c567');
check('B opens A frame', cipherB.open(frame.slice(4)).t === 'proofOk');

// MARK: - Framing

console.log('framing');
{
  const a = new FrameCipher(sessionA.sessionKey, transcript, 'A');
  const b = new FrameCipher(sessionB.sessionKey, transcript, 'B');
  const f1 = a.seal({ t: 'digest', records: [], more: false });
  const f2 = a.seal({ t: 'want', ids: ['x'], more: false });
  const reader = new FrameReader();
  // Feed in awkward chunks: split inside a length prefix.
  const wire = Buffer.concat([Buffer.from(f1), Buffer.from(f2)]);
  let frames = [];
  frames = frames.concat(reader.push(wire.subarray(0, 3)));
  frames = frames.concat(reader.push(wire.subarray(3, 10)));
  frames = frames.concat(reader.push(wire.subarray(10)));
  check('frame reader reassembles split chunks', frames.length === 2);
  check('frames open in order',
    b.open(frames[0]).t === 'digest' && b.open(frames[1]).t === 'want');

  // Replay: the first frame again must fail (counter moved).
  let replayRejected = false;
  try { b.open(frames[0]); } catch { replayRejected = true; }
  check('a replayed frame is rejected', replayRejected);

  // Tamper: flip a ciphertext bit.
  const a2 = new FrameCipher(sessionA.sessionKey, transcript, 'A');
  const b2 = new FrameCipher(sessionB.sessionKey, transcript, 'B');
  const good = a2.seal({ t: 'done', applied: 0, sent: 0 });
  const bad = good.slice();
  bad[6] ^= 0x01;
  let tamperRejected = false;
  try { b2.open(bad.slice(4)); } catch { tamperRejected = true; }
  check('a tampered frame is rejected', tamperRejected);

  // Direction: B cannot open its own frame as if from A.
  const bOnly = new FrameCipher(sessionB.sessionKey, transcript, 'B');
  const own = bOnly.seal({ t: 'auth', sig: 'x' });
  let directionRejected = false;
  try { bOnly.open(own.slice(4)); } catch { directionRejected = true; }
  check('a frame in the wrong direction is rejected', directionRejected);

  let oversizeRejected = false;
  try {
    new FrameReader().push(lengthPrefixed(new Uint8Array(1024 * 1024 + 1)));
  } catch { oversizeRejected = true; }
  check('an over-cap frame length is rejected', oversizeRejected);

  const plain = plaintextFrame({ t: 'hello', v: 1 });
  const plainFrames = new FrameReader().push(plain);
  check('plaintext hello frame round-trips',
    JSON.parse(new TextDecoder().decode(plainFrames[0])).t === 'hello');
}

// MARK: - Words and code

console.log('words and code');
check('256 confirm words', CONFIRM_WORDS.length === 256);
check('confirm words are unique', new Set(CONFIRM_WORDS).size === 256);
{
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const { utf8ToBytes, bytesToHex } = await import('@noble/hashes/utils.js');
  check('confirm word list checksum (frozen for v1)',
    bytesToHex(sha256(utf8ToBytes(CONFIRM_WORDS.join('\n')))) ===
      '4b4f33808e8aa176e367c035dcf82feb2505569d63c2b34bd265fe92057cbef5');
}
check('code alphabet has 31 unambiguous symbols',
  protocol.CODE_ALPHABET.length === 31 && !/[01ILO]/.test(protocol.CODE_ALPHABET));
{
  let counter = 0;
  const code = generateCode((n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) { out[i] = counter % 256; counter += 37; }
    return out;
  });
  check('generated code is 8 alphabet symbols', isValidCode(code), code);
  check('formatCode groups XXXX-XXXX', formatCode(code) === `${code.slice(0, 4)}-${code.slice(4)}`);
}
check('normalizeCode forgives case and separators', normalizeCode(' k7qx-4mnp ') === 'K7QX4MNP');
check('codes with look-alike characters are invalid', !isValidCode('K7QX-4MN0') && !isValidCode('SHORT'));
check('code link round-trips',
  parseCodeLink(codeLinkUrl('K7QX4MNP', idA.deviceId))?.code === 'K7QX4MNP' &&
  parseCodeLink(codeLinkUrl('K7QX4MNP', idA.deviceId))?.deviceId === idA.deviceId);
check('a non-link URL does not parse', parseCodeLink('https://example.com') === null);

// MARK: - Code gate

console.log('code gate');
{
  const t0 = 1_000_000;
  const gate = new CodeGate('K7QX4MNP', t0 + protocol.CODE_TTL_MS);
  check('wrong proof counts an attempt',
    gate.check(codeProof('AAAAAAAA', transcript), transcript, t0) === 'wrong' &&
    gate.attemptsLeft === 2);
  check('correct proof is accepted once',
    gate.check(proof, transcript, t0) === 'ok');
  check('the same code cannot pair twice',
    gate.check(proof, transcript, t0) === 'consumed');
}
{
  const t0 = 2_000_000;
  const gate = new CodeGate('K7QX4MNP', t0 + protocol.CODE_TTL_MS);
  check('an expired code refuses even the right proof',
    gate.check(proof, transcript, t0 + protocol.CODE_TTL_MS) === 'expired');
}
{
  const t0 = 3_000_000;
  const gate = new CodeGate('K7QX4MNP', t0 + protocol.CODE_TTL_MS);
  const wrong = codeProof('AAAAAAAA', transcript);
  gate.check(wrong, transcript, t0);
  gate.check(wrong, transcript, t0);
  check('the third wrong attempt burns the code',
    gate.check(wrong, transcript, t0) === 'burned');
  check('a burned code refuses the right proof',
    gate.check(proof, transcript, t0) === 'burned');
}

// MARK: - Pairing state machine

console.log('pairing state machine');
{
  const shower = new PairingFlow();
  shower.showCode();
  shower.helloExchanged('Vector Phone');
  shower.proofAccepted(['wagon', 'yardstick', 'fret', 'lathe']);
  shower.confirmLocal();
  check('one-sided confirm is not paired', shower.phase === 'confirmWords');
  shower.confirmPeer();
  check('both confirms pair', shower.phase === 'paired');
}
{
  const enterer = new PairingFlow();
  enterer.connect();
  enterer.helloExchanged('Vector Mac');
  enterer.proofAccepted(['wagon', 'yardstick', 'fret', 'lathe']);
  enterer.confirmPeer();
  enterer.confirmLocal();
  check('enterer pairs in either confirm order', enterer.phase === 'paired');
}
{
  const flow = new PairingFlow();
  let threw = false;
  try { flow.confirmLocal(); } catch { threw = true; }
  check('confirm before the confirm step is illegal', threw);
  flow.showCode();
  flow.fail('expired');
  check('failure is recorded', flow.phase === 'failed' && flow.failure === 'expired');
  flow.showCode();
  check('a fresh code can be shown after failure', flow.phase === 'showingCode');
}

// MARK: - Digest, want, last-writer-wins

console.log('digest and last-writer-wins');
const record = (id, updatedAt, extra = {}) => ({
  schema: 1, id, kind: 'text', text: `clip ${id}`,
  createdAt: 100, updatedAt, pinned: false, board: null,
  origin: { deviceId: 'dev', platform: 'macos' }, deleted: false, ...extra,
});
check('canonical JSON sorts keys at every depth',
  canonicalJson({ b: 1, a: { d: 2, c: 3 } }) === '{"a":{"c":3,"d":2},"b":1}');
check('canonical JSON drops undefined',
  canonicalJson({ a: 1, b: undefined }) === '{"a":1}');
check('record hash is key-order independent',
  recordHash(record('a', 10)) ===
  recordHash(Object.fromEntries(Object.entries(record('a', 10)).reverse())));

{
  const local = digestOf([record('a', 10), record('b', 20), record('c', 30)]);
  const peer = digestOf([
    record('a', 10),               // identical
    record('b', 25),               // peer newer
    record('c', 30, { deleted: true, text: undefined }), // peer tombstone, same time
    record('d', 5),                // peer only
  ]);
  const want = computeWant(local, peer);
  check('want asks for newer and missing records', want.includes('b') && want.includes('d'));
  check('want does not ask for identical records', !want.includes('a'));
  // The tombstone tie is decided by hash, deterministically
  // on both sides: exactly one direction wants it.
  const backWant = computeWant(peer, local);
  check('a same-time conflict resolves one way only',
    want.includes('c') !== backWant.includes('c'));
}
check('newer updatedAt wins', recordWins({ updatedAt: 2, hash: 'a' }, { updatedAt: 1, hash: 'z' }));
check('older updatedAt loses', !recordWins({ updatedAt: 1, hash: 'z' }, { updatedAt: 2, hash: 'a' }));
check('hash breaks ties', recordWins({ updatedAt: 1, hash: 'b' }, { updatedAt: 1, hash: 'a' }));
{
  // A tombstone newer than the live record wins; the live
  // record never resurrects it.
  const live = digestOf([record('x', 10)])[0];
  const tomb = digestOf([record('x', 11, { deleted: true, text: undefined })])[0];
  check('a newer tombstone beats the live record', recordWins(tomb, live) && !recordWins(live, tomb));
}

// MARK: - Record validation

console.log('record validation');
check('a plain record validates', isLinkRecord(record('a', 10)));
check('a video kind is rejected (closed kind set)', !isLinkRecord(record('a', 10, { kind: 'video' })));
check('an unknown key is rejected', !isLinkRecord(record('a', 10, { evil: true })));
check('a non-schema-1 record is rejected', !isLinkRecord(record('a', 10, { schema: 2 })));
const sealed = {
  schema: 1, id: 's1', kind: 'text', createdAt: 100, updatedAt: 110,
  pinned: false, board: null, origin: { deviceId: 'dev', platform: 'macos' },
  deleted: false,
  protected: {
    v: 1, room: 'sensitive', kdfSalt: bytesToBase64(fill(16, 7)), iter: 210000,
    nonce: bytesToBase64(fill(12, 3)), ct: bytesToBase64(fill(32, 9)),
  },
};
check('a sealed Protected record validates', isLinkRecord(sealed));
check('a sealed record with plaintext content is rejected',
  !isLinkRecord({ ...sealed, text: 'leak' }));
check('a protected tombstone carrying an envelope is rejected',
  !isLinkRecord({ ...sealed, deleted: true }));
check('base64 round-trips', hex(base64ToBytes(bytesToBase64(fill(37, 200)))) === hex(fill(37, 200)));

if (failures > 0) {
  console.log(`\n${failures} link check(s) FAILED`);
  process.exit(1);
}
console.log('\nDevice-linking protocol holds: vectors, gate, flow, digest and validation all match.');
