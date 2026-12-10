/** Small display helpers shared by the gallery and detail views. */

/** The Mac's relative-time shape: fresh clips read "just now"
 *  (never "in 0 seconds"), then minutes, hours, days. */
export function relativeTime(epochSeconds: number): string {
  const seconds = Math.floor(Date.now() / 1000 - epochSeconds);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(epochSeconds * 1000).toLocaleDateString();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A video duration for tile badges and the detail meta card:
 *  "0:42" under an hour, "1:02:03" above it. */
export function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
  return `${Math.floor(totalSeconds / 60)}:${ss}`;
}

/** The host of a link clip's URL, for tile footers. */
export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** True when a colour clip's text is a plain hex colour we can
 *  paint as a swatch. */
export function isHexColor(text: string): boolean {
  return /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text.trim());
}

/** Heuristic for the Design C tile's mono variant: short,
 *  single-line clips that read as code, commands, or tokens
 *  (a one-time code, a shell command, an API token) render in
 *  JetBrains Mono; ordinary prose stays in the UI sans. Kept
 *  deliberately conservative — a miss renders prose in sans,
 *  which is the pre-mono behaviour, never the reverse. */
export function isCodeLikeText(text: string): boolean {
  const t = text.trim();
  if (!t || t.includes('\n') || t.length > 120) return false;
  // Pure numbers / codes with light separators: "504229", "12:30".
  if (/^\d[\d\s.,:%+\-/]*$/.test(t)) return true;
  // Shell / code punctuation: "git push x && eas build",
  // "--profile production", "a => b", "ns::thing".
  if (/(&&|\|\||=>|`|::|--[A-Za-z])/.test(t)) return true;
  // Token-shaped words (snake_case, long hex runs) without
  // sentence punctuation: "hatch-sc_4f2a · d8faef27c91b".
  const tokens = t.split(/[\s·|]+/).filter(Boolean);
  const codey = tokens.filter(
    (w) => w.includes('_') || /^[0-9a-f]{6,}$/i.test(w),
  ).length;
  if (codey >= 1 && !/[.!?]\s+[A-Z]/.test(t) && !/[.!?]$/.test(t)) return true;
  return false;
}
