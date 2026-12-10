#!/usr/bin/env node
/**
 * Smart Board matcher tests (Dec 10, 2026): pin the source →
 * board matching rules in src/lib/smartboard.ts — the same
 * rules the Mac ports in main.swift (smartBoardMatch), so a
 * clip files identically no matter which device captured it.
 *
 * The matcher is a dependency-free TypeScript module; this
 * script transpiles it with the repo's own typescript
 * devDependency and exercises the real functions. Run with
 * `npm run test:smartboard` (after `npm ci`).
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'src/lib/smartboard.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const scratch = mkdtempSync(join(tmpdir(), 'smartboard-test-'));
const modulePath = join(scratch, 'smartboard.mjs');
writeFileSync(modulePath, outputText);
const { normalizeBoardKey, domainStem, sourceCandidateKeys, smartBoardAssignment } =
  await import(pathToFileURL(modulePath).href);

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.log(
      `FAIL  ${name} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

console.log('board-name normalization (emoji/symbols stripped, core name kept)');
check('"Instagram 📸" keys to instagram', normalizeBoardKey('Instagram 📸'), 'instagram');
check('"Laptop 💻" keys to laptop', normalizeBoardKey('Laptop 💻'), 'laptop');
check('leading emoji stripped too', normalizeBoardKey('📌 Pinned Stuff'), 'pinned stuff');
check('whitespace collapsed', normalizeBoardKey('  My   Board  '), 'my board');
check('emoji-only name keys to nothing', normalizeBoardKey('📸'), '');
check('plain name just folds case', normalizeBoardKey('InStAgRaM'), 'instagram');

console.log('domain stems');
check('instagram.com', domainStem('https://www.instagram.com/p/ABC123/'), 'instagram');
check('link-shim host l.instagram.com', domainStem('https://l.instagram.com/?u=x'), 'instagram');
check('instagr.am aliases to instagram', domainStem('https://instagr.am/p/x'), 'instagram');
check('youtu.be aliases to youtube', domainStem('https://youtu.be/abc123'), 'youtube');
check('subdomain keeps registrable stem', domainStem('https://music.youtube.com/watch?v=1'), 'youtube');
check('co.uk registrable is the third label', domainStem('https://www.bbc.co.uk/news/1'), 'bbc');
check('x.com stems to x', domainStem('https://x.com/user/status/1'), 'x');
check('not a URL stems to null', domainStem('just some text'), null);

console.log('source identity keys');
check(
  'package id reduces to its app stem',
  sourceCandidateKeys(null, 'com.instagram.android'),
  ['instagram', 'com.instagram.android'],
);
check('plain app name is one whole key', sourceCandidateKeys('Google Chrome', null), [
  'google chrome',
]);
check('bundle id stems past vendor segments', sourceCandidateKeys(null, 'com.google.Chrome'), [
  'chrome',
  'com.google.chrome',
]);

console.log('assignment — the required cases');
const BOARDS = ['Instagram 📸', 'Laptop 💻'];
check(
  'Instagram link share → Instagram 📸 board',
  smartBoardAssignment(null, { text: 'https://www.instagram.com/p/ABC123/' }, BOARDS),
  'Instagram 📸',
);
check(
  'Instagram image share (source-tagged) → Instagram 📸 board',
  smartBoardAssignment(null, { sourceApp: 'Instagram' }, BOARDS),
  'Instagram 📸',
);
check(
  'Instagram image share (package id) → Instagram 📸 board',
  smartBoardAssignment(null, { sourceId: 'com.instagram.android' }, BOARDS),
  'Instagram 📸',
);
check(
  'non-matching source → no board',
  smartBoardAssignment(null, { sourceApp: 'WhatsApp', text: 'hello there' }, BOARDS),
  null,
);
check(
  'matching source but the board does not exist → no assignment, no creation',
  smartBoardAssignment(null, { text: 'https://www.instagram.com/p/x/' }, ['Laptop 💻']),
  null,
);
check('no boards at all → no assignment', smartBoardAssignment(null, { sourceApp: 'Instagram' }, []), null);
check(
  'a manually-boarded clip is not moved',
  smartBoardAssignment('Laptop 💻', { text: 'https://www.instagram.com/p/x/' }, BOARDS),
  'Laptop 💻',
);
check(
  'case difference still matches, board keeps its own spelling',
  smartBoardAssignment(null, { sourceApp: 'INSTAGRAM' }, ['instagram']),
  'instagram',
);
check(
  'case difference on the domain path too',
  smartBoardAssignment(null, { text: 'https://www.instagram.com/p/x/' }, ['INSTAGRAM']),
  'INSTAGRAM',
);

console.log('assignment — ordering and edges');
check(
  'source identity outranks the domain stem',
  smartBoardAssignment(
    null,
    { sourceApp: 'Safari', text: 'https://www.instagram.com/p/x/' },
    ['Safari', 'Instagram'],
  ),
  'Safari',
);
check(
  'a URL inside a sentence still stems',
  smartBoardAssignment(null, { text: 'check this https://youtu.be/abc out' }, ['YouTube']),
  'YouTube',
);
check(
  'an emoji-only board can never be matched',
  smartBoardAssignment(null, { sourceApp: 'Instagram' }, ['📸']),
  null,
);
check(
  'bundle stem files a browser copy',
  smartBoardAssignment(null, { sourceId: 'com.google.Chrome' }, ['Chrome']),
  'Chrome',
);

if (failures > 0) {
  console.log(`\n${failures} smart-board check(s) FAILED`);
  process.exit(1);
}
console.log('\nSmart Board matcher holds: normalization, stems, priority and the no-move rule.');
