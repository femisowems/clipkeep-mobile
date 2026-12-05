import { API_BASE } from './config';
import { applyPullPage, getLastRev } from './db';
import type { PullPage } from './types';

/**
 * The sync API client. Every call carries the access token as a
 * Bearer header (the API's authorizer accepts this client's
 * tokens); a 401 triggers exactly one refresh + retry via the
 * session's token provider.
 */

export interface TokenProvider {
  /** A currently-valid access token, refreshing if needed. Throws
   *  AuthError when the session is dead. */
  getAccessToken: () => Promise<string>;
  /** Force a refresh after a 401 and return the new access token. */
  refreshAccessToken: () => Promise<string>;
}

async function authedFetch(
  path: string,
  init: RequestInit,
  tokens: TokenProvider,
): Promise<Response> {
  const withToken = async (token: string): Promise<Response> =>
    fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });

  let res = await withToken(await tokens.getAccessToken());
  if (res.status === 401) {
    res = await withToken(await tokens.refreshAccessToken());
  }
  return res;
}

async function pullPage(sinceRev: number, tokens: TokenProvider): Promise<PullPage> {
  const res = await authedFetch(`/sync/pull?sinceRev=${sinceRev}`, { method: 'GET' }, tokens);
  if (!res.ok) {
    throw new Error(`Pull failed (${res.status}).`);
  }
  return (await res.json()) as PullPage;
}

/** Pull every page since the stored watermark, applying each page
 *  before advancing. Returns how many records changed. */
export async function pullAll(tokens: TokenProvider): Promise<number> {
  let sinceRev = await getLastRev();
  let changed = 0;
  for (;;) {
    const page = await pullPage(sinceRev, tokens);
    await applyPullPage(page.items, page.nextSinceRev);
    changed += page.items.length;
    sinceRev = page.nextSinceRev;
    if (!page.hasMore) return changed;
  }
}

export interface PresignDownload {
  exists: boolean;
  downloadUrl?: string;
}

/** Mint a presigned GET for an image's bytes (content-addressed by
 *  sha256). A missing object is exists:false — the clip renders
 *  from its metadata. */
export async function presignDownload(
  sha256: string,
  ext: string,
  tokens: TokenProvider,
): Promise<PresignDownload> {
  const res = await authedFetch(
    '/uploads/presign',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256, ext, action: 'download' }),
    },
    tokens,
  );
  if (!res.ok) {
    throw new Error(`Presign failed (${res.status}).`);
  }
  return (await res.json()) as PresignDownload;
}

/** File extension for an image record's original filename. */
export function imageExt(file: string): string {
  const dot = file.lastIndexOf('.');
  return dot >= 0 ? file.slice(dot + 1).toLowerCase() : '';
}
