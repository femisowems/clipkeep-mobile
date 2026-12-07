/**
 * Snippet placeholder substitution (roadmap #8) — a pure module:
 * no React, no I/O. Callers supply the values that need the
 * outside world (the clipboard text, the current time).
 *
 * A placeholder is `{word}` — one or more letters, digits or
 * underscores in braces; digit-leading names like {9lives}
 * count (same grammar as the Mac engine). Three names fill
 * themselves (AUTO): {date}, {time}, {clipboard}. Every other
 * name is an ASKED placeholder the user types a value for at
 * use time — {myName} included, until a profile-name setting
 * exists.
 */

const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g;

const AUTO_NAMES: ReadonlySet<string> = new Set(['date', 'time', 'clipboard']);

export function isAutoPlaceholder(name: string): boolean {
  return AUTO_NAMES.has(name);
}

/** Placeholder names in order of first appearance, de-duplicated. */
export function parsePlaceholders(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

/** The placeholders the user must supply a value for. */
export function askedPlaceholders(text: string): string[] {
  return parsePlaceholders(text).filter((name) => !isAutoPlaceholder(name));
}

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/** "Dec 7, 2026" — hand-rolled so the format is identical on
 *  every device, whatever its locale. */
export function formatSnippetDate(d: Date): string {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

/** "4:22 PM" — 12-hour clock, no leading zero, minutes padded. */
export function formatSnippetTime(d: Date): string {
  const hours24 = d.getHours();
  const suffix = hours24 >= 12 ? 'PM' : 'AM';
  const hours = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes} ${suffix}`;
}

/** The AUTO values for one fill-in, from the caller's reads. */
export function autoValues(clipboardText: string, now: Date = new Date()): Record<string, string> {
  return {
    date: formatSnippetDate(now),
    time: formatSnippetTime(now),
    clipboard: clipboardText,
  };
}

/**
 * Produce the finished text. An asked placeholder with no value
 * yet (missing or empty) stays literal in the output, so the
 * live preview always shows what is still missing; AUTO names
 * resolve from `autos`. Asked values win over autos by name —
 * the two sets are disjoint today, but the rule stays simple.
 */
export function resolveSnippet(
  text: string,
  askedValues: Record<string, string>,
  autos: Record<string, string>,
): string {
  return text.replace(PLACEHOLDER_RE, (whole, name: string) => {
    const asked = askedValues[name];
    if (asked !== undefined && asked !== '') return asked;
    if (isAutoPlaceholder(name)) return autos[name] ?? whole;
    return whole;
  });
}
