/**
 * Smart Boards (Dec 10, 2026): automatic board assignment by
 * source. When a clip is captured, if a board ALREADY exists
 * whose name matches the clip's source, the clip is filed
 * under it at intake — no manual filing, and the matcher
 * never creates a board. The assignment is just the record's
 * board field set before insert, so it syncs like any other
 * board membership; a clip the user already filed is never
 * moved (the funnel only calls this for board == null).
 *
 * Match signals, in order:
 *  1. Source app identity — a bundle/package id is reduced
 *     to its app stem (com.instagram.android → instagram);
 *     a plain app name is used whole ("Google Chrome").
 *  2. The domain stem of the first URL in the clip's text
 *     (instagram.com / instagr.am → instagram).
 *
 * Board names are matched on their CORE name: emoji and
 * symbols are stripped and case is folded, so the board
 * "Instagram 📸" is the board the instagram stem matches.
 * The emoji itself never matches anything — a board named
 * only "📸" has an empty key and is unmatchable.
 *
 * Pure functions, no imports: the same rules are ported
 * line-for-line in the Mac's main.swift (smartBoardMatch),
 * and scripts/smartboard-test.mjs exercises this file
 * directly.
 */

const STRIP_RE = /[\p{Extended_Pictographic}\p{S}\uFE0F\u200D\u20E3]/gu;

/** A board name's match key: emoji/symbols removed, case
 *  folded, whitespace collapsed and trimmed. Applied to
 *  board names and to plain source-app names alike. */
export function normalizeBoardKey(name: string): string {
  return name.replace(STRIP_RE, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const SECOND_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'org.au',
  'co.nz', 'org.nz', 'com.br', 'co.jp', 'ne.jp', 'com.cn',
  'com.tw', 'com.hk', 'co.in', 'com.mx', 'com.sg', 'co.za',
  'com.ar', 'com.pl',
]);

/** Shorteners / shim hosts whose registrable domain is not
 *  the name a board would carry. Deliberately tiny: only
 *  aliases whose target is unambiguous (t.co is not one —
 *  anything can hide behind it). */
const DOMAIN_ALIASES: Record<string, string> = {
  'instagr.am': 'instagram',
  'youtu.be': 'youtube',
  'fb.watch': 'facebook',
};

const HOST_PREFIXES = ['www.', 'm.', 'mobile.', 'l.'];

/** The first http(s) URL inside a text, or null. */
export function firstUrlIn(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s<>"')\]]+/i);
  return match ? match[0] : null;
}

/** The board-facing stem of a URL's host: prefixes stripped
 *  (www., m., and link-shim l.), the registrable domain
 *  reduced to its distinctive label (instagram.com →
 *  instagram, bbc.co.uk → bbc), aliases resolved. */
export function domainStem(url: string): string | null {
  const match = url.match(/^https?:\/\/([^\/?#]+)/i);
  if (!match) return null;
  let host = match[1].toLowerCase();
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  host = host.split(':')[0];
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of HOST_PREFIXES) {
      if (host.startsWith(prefix)) {
        host = host.slice(prefix.length);
        stripped = true;
      }
    }
  }
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join('.');
  const registrable =
    SECOND_LEVEL_SUFFIXES.has(lastTwo) && labels.length >= 3
      ? labels.slice(-3).join('.')
      : lastTwo;
  const alias = DOMAIN_ALIASES[registrable];
  if (alias) return alias;
  return registrable.split('.')[0] || null;
}

const ID_STOP_SEGMENTS = new Set([
  'com', 'net', 'org', 'io', 'co', 'app', 'apps', 'android', 'ios', 'mobile', 'www',
]);

/** Well-known bundle stems that are not the app's name. */
const APP_STEM_ALIASES: Record<string, string> = {
  katana: 'facebook', // com.facebook.katana
  orca: 'messenger', // com.facebook.orca
  mobilesafari: 'safari', // com.apple.mobilesafari
};

/** Ordered match keys for a clip's source identity: for each
 *  of sourceId then sourceApp, a bundle/package id first
 *  contributes its app stem, then the value's own normalized
 *  form (the whole name for a plain app name). */
export function sourceCandidateKeys(
  sourceApp?: string | null,
  sourceId?: string | null,
): string[] {
  const keys: string[] = [];
  const push = (key: string | null | undefined) => {
    if (key && !keys.includes(key)) keys.push(key);
  };
  for (const raw of [sourceId, sourceApp]) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes('.') && !trimmed.includes(' ')) {
      const segments = trimmed
        .toLowerCase()
        .split('.')
        .filter((s) => s && !ID_STOP_SEGMENTS.has(s));
      if (segments.length > 0) {
        const stem = segments[segments.length - 1];
        push(APP_STEM_ALIASES[stem] ?? stem);
      }
    }
    push(normalizeBoardKey(trimmed));
  }
  return keys;
}

export interface SmartBoardSignals {
  sourceApp?: string | null;
  sourceId?: string | null;
  text?: string | null;
}

/** The existing board a clip's source names, spelled the
 *  way the board itself is spelled — or null when no board
 *  matches (or none exists). First board wins when two
 *  boards normalize to the same key. */
export function smartBoardFor(
  signals: SmartBoardSignals,
  boardNames: string[],
): string | null {
  const byKey = new Map<string, string>();
  for (const name of boardNames) {
    const key = normalizeBoardKey(name);
    if (key && !byKey.has(key)) byKey.set(key, name);
  }
  if (byKey.size === 0) return null;
  const candidates = sourceCandidateKeys(signals.sourceApp, signals.sourceId);
  if (signals.text) {
    const url = firstUrlIn(signals.text);
    if (url) {
      const stem = domainStem(url);
      if (stem && !candidates.includes(stem)) candidates.push(stem);
    }
  }
  for (const candidate of candidates) {
    const hit = byKey.get(candidate);
    if (hit !== undefined) return hit;
  }
  return null;
}

/** The board a clip should carry: its current board when it
 *  has one (a manual filing is never overridden), otherwise
 *  the Smart Board match. This is the only entry point the
 *  capture funnel calls. */
export function smartBoardAssignment(
  currentBoard: string | null,
  signals: SmartBoardSignals,
  boardNames: string[],
): string | null {
  if (currentBoard != null) return currentBoard;
  return smartBoardFor(signals, boardNames);
}
