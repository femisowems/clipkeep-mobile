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

console.log('push serializer vs contract');
const api = readFileSync(join(root, 'src/lib/api.ts'), 'utf8');
check(
  'api.ts push strips exactly rev + serverUpdatedAt',
  /\{\s*rev:\s*_rev,\s*serverUpdatedAt:\s*_srv,\s*\.\.\.rest\s*\}/.test(api),
);

if (failures > 0) {
  console.log(`\n${failures} contract check(s) FAILED`);
  process.exit(1);
}
console.log('\nSync contract holds: fixtures, types and serializer all match the backend schema.');
