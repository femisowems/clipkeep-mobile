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
