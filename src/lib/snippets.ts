/**
 * Snippet placeholder substitution (roadmap #8) — a pure module:
 * no React, no I/O. Callers supply the values that need the
 * outside world (the clipboard text, the current time, the
 * configured profile name).
 *
 * A placeholder is `{word}` or `{word:default}` — one or more
 * letters, digits or underscores in braces; digit-leading names
 * like {9lives} count (same grammar as the Mac engine). The
 * first colon splits the name from the default; the default is
 * everything after it up to the closing brace (spaces allowed,
 * braces not), trimmed. {date}, {time} and {clipboard} fill
 * themselves (AUTO); a default written on an auto name is
 * ignored. {myName} is AUTO only when a profile name is
 * configured — otherwise it is ASKED like any other name.
 * Asked placeholders are unique by name in first-appearance
 * order; when a name repeats with different defaults, the
 * first default wins.
 */

const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)(?::([^{}]*))?\}/g;

const AUTO_NAMES: ReadonlySet<string> = new Set(['date', 'time', 'clipboard']);

export interface Placeholder {
  name: string;
  /** The default from `{name:default}` — the first one written
   *  for the name wins. Absent when no occurrence carries one. */
  def?: string;
}

/** True when the name fills itself. {myName} counts only when
 *  a profile name is configured (passed in non-empty). */
export function isAutoPlaceholder(name: string, myName?: string): boolean {
  return AUTO_NAMES.has(name) || (name === 'myName' && !!myName);
}

/** Placeholders in order of first appearance, de-duplicated by
 *  name, each carrying the first default written for it. */
export function parsePlaceholderDetails(text: string): Placeholder[] {
  const out: Placeholder[] = [];
  const byName = new Map<string, Placeholder>();
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const name = match[1];
    const rawDefault = match[2];
    const def =
      rawDefault !== undefined && rawDefault.trim() !== '' ? rawDefault.trim() : undefined;
    const existing = byName.get(name);
    if (!existing) {
      const entry: Placeholder = def !== undefined ? { name, def } : { name };
      byName.set(name, entry);
      out.push(entry);
    } else if (existing.def === undefined && def !== undefined) {
      existing.def = def;
    }
  }
  return out;
}

/** Placeholder names in order of first appearance, de-duplicated. */
export function parsePlaceholders(text: string): string[] {
  return parsePlaceholderDetails(text).map((p) => p.name);
}

/** The placeholders the user must supply a value for, with
 *  their defaults. {myName} is asked only when no profile name
 *  is configured. */
export function askedPlaceholders(text: string, myName?: string): Placeholder[] {
  return parsePlaceholderDetails(text).filter((p) => !isAutoPlaceholder(p.name, myName));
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

/** The AUTO values for one fill-in, from the caller's reads.
 *  `myName` is included only when a profile name is configured —
 *  its presence in the map is what makes {myName} resolve
 *  automatically in resolveSnippet. */
export function autoValues(
  clipboardText: string,
  now: Date = new Date(),
  myName?: string,
): Record<string, string> {
  const values: Record<string, string> = {
    date: formatSnippetDate(now),
    time: formatSnippetTime(now),
    clipboard: clipboardText,
  };
  if (myName) values.myName = myName;
  return values;
}

export interface SnippetSegment {
  text: string;
  /** True when this segment is an asked placeholder that stayed
   *  literal — no value typed and no default to fall back to.
   *  The fill-in preview highlights these so what is still
   *  missing is impossible to miss. */
  literal: boolean;
}

function resolveSegment(
  name: string,
  whole: string,
  askedValues: Record<string, string>,
  autos: Record<string, string>,
  defaults: ReadonlyMap<string, string>,
): SnippetSegment {
  // Auto names resolve from `autos`; a default written on an
  // auto name is ignored. {myName} is auto exactly when the
  // caller configured a name (autoValues includes it then).
  if (AUTO_NAMES.has(name) || (name === 'myName' && !!autos.myName)) {
    const value = autos[name];
    return { text: value !== undefined ? value : whole, literal: false };
  }
  const asked = askedValues[name];
  if (asked !== undefined && asked !== '') return { text: asked, literal: false };
  const def = defaults.get(name);
  if (def !== undefined) return { text: def, literal: false };
  return { text: whole, literal: true };
}

/**
 * The finished text as segments, so a caller can render the
 * parts that stayed literal differently (the fill-in preview
 * colours them amber). An asked placeholder resolves to its
 * typed value, else its default, else stays literal; every
 * occurrence of a name resolves the same way.
 */
export function resolveSnippetSegments(
  text: string,
  askedValues: Record<string, string>,
  autos: Record<string, string>,
): SnippetSegment[] {
  const defaults = new Map<string, string>();
  for (const p of parsePlaceholderDetails(text)) {
    if (p.def !== undefined) defaults.set(p.name, p.def);
  }
  const segments: SnippetSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ text: text.slice(last, index), literal: false });
    segments.push(resolveSegment(match[1], match[0], askedValues, autos, defaults));
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), literal: false });
  return segments;
}

/** Produce the finished text (the segments, joined). */
export function resolveSnippet(
  text: string,
  askedValues: Record<string, string>,
  autos: Record<string, string>,
): string {
  return resolveSnippetSegments(text, askedValues, autos)
    .map((s) => s.text)
    .join('');
}
