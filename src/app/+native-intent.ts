import { stashGoogleAuthCode } from '../lib/google-auth-pending';

/**
 * System deep links that aren't routes. The Cognito hosted-UI
 * redirect (clipkeep://auth?code=…) is a sign-in callback, not a
 * screen: stash the code for the session layer to exchange, and
 * land on the root route instead of the unmatched-route page.
 * Every other link passes through untouched.
 */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    const withoutScheme = path.startsWith('clipkeep://')
      ? path.slice('clipkeep://'.length)
      : path;
    const [pathname, query = ''] = withoutScheme.split('?');
    if (pathname === '/capture' || pathname === 'capture') {
      // The Quick Settings tile's deep link: not a screen of
      // its own — the Gallery sees the capture flag and saves
      // the current clipboard.
      return '/?capture=1';
    }
    if (pathname === '/link' || pathname === 'link') {
      // A pairing QR scanned with the camera app: land on
      // Settings, where the Linked Devices flow shows. The
      // code itself is picked up by the link provider from
      // the original URL — it never becomes a route param.
      return '/settings';
    }
    if (pathname === '/auth' || pathname === 'auth') {
      const code = new URLSearchParams(query.split('#')[0]).get('code');
      if (code) stashGoogleAuthCode(code);
      return '/';
    }
  } catch {
    // Never let link handling crash the app; fall through.
  }
  return path;
}
