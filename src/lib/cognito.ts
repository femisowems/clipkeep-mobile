import {
  AUTHORIZE_ENDPOINT,
  CLIENT_ID,
  IDP_ENDPOINT,
  REDIRECT_URI,
  REVOKE_ENDPOINT,
  TOKEN_ENDPOINT,
} from './config';

/**
 * Native Cognito auth over the IDP API — the exact protocol the Mac
 * app speaks (v2.19.3+): InitiateAuth asks for an EMAIL_OTP
 * challenge, RespondToAuthChallenge answers it. A fresh address gets
 * the same challenge — the account is created when the challenge
 * completes — so sign-up and sign-in are one flow. Refresh runs
 * through the hosted-UI token endpoint, again like the Mac.
 */

export interface TokenBundle {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  /** Epoch milliseconds at which the access token expires. */
  expiresAt: number;
  email: string;
}

export class AuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Cognito's error names arrive in __type, sometimes carrying a
 *  namespace prefix ("...#CodeMismatchException") — match on the
 *  trailing name. The copy mirrors the Mac's: written for the
 *  person holding the code email, never Cognito's own wording. */
export function cognitoErrorMessage(code: string): string {
  switch (code) {
    case 'CodeMismatchException':
      return "That code didn't match. Check it and try again.";
    case 'ExpiredCodeException':
      return 'That code has expired. Send a new one and try again.';
    case 'NotAuthorizedException':
      return "This sign-in can't be completed that way.";
    case 'LimitExceededException':
    case 'TooManyRequestsException':
      return 'Too many attempts. Wait a few minutes and try again.';
    default:
      return 'Something went wrong talking to ClipKeep Cloud. Check your connection and try again.';
  }
}

interface CognitoErrorBody {
  __type?: string;
  message?: string;
}

async function idpCall<T>(target: string, body: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(IDP_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': `AWSCognitoIdentityProviderService.${target}`,
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AuthError('NetworkError', cognitoErrorMessage('NetworkError'));
  }
  const json = (await res.json().catch(() => ({}))) as CognitoErrorBody & Record<string, unknown>;
  if (!res.ok) {
    const rawType = typeof json.__type === 'string' ? json.__type : '';
    const code = rawType.split('#').pop() ?? 'Unknown';
    throw new AuthError(code, cognitoErrorMessage(code));
  }
  return json as T;
}

interface AuthenticationResult {
  AccessToken: string;
  IdToken: string;
  RefreshToken?: string;
  ExpiresIn: number;
}

function toBundle(result: AuthenticationResult, email: string, fallbackRefresh?: string): TokenBundle {
  const refreshToken = result.RefreshToken ?? fallbackRefresh;
  if (!refreshToken) {
    throw new AuthError('Unknown', cognitoErrorMessage('Unknown'));
  }
  return {
    accessToken: result.AccessToken,
    idToken: result.IdToken,
    refreshToken,
    expiresAt: Date.now() + result.ExpiresIn * 1000,
    email,
  };
}

/** Step 1: ask Cognito to email a one-time code. Returns the opaque
 *  session the code answer must carry. */
export async function initiateEmailOtp(email: string): Promise<{ session: string }> {
  const res = await idpCall<{ Session?: string; AuthenticationResult?: AuthenticationResult }>(
    'InitiateAuth',
    {
      ClientId: CLIENT_ID,
      AuthFlow: 'USER_AUTH',
      AuthParameters: {
        USERNAME: email,
        PREFERRED_CHALLENGE: 'EMAIL_OTP',
      },
    },
  );
  if (!res.Session) {
    throw new AuthError('Unknown', cognitoErrorMessage('Unknown'));
  }
  return { session: res.Session };
}

/** Step 2: answer the EMAIL_OTP challenge with the emailed code. */
export async function respondEmailOtp(
  email: string,
  code: string,
  session: string,
): Promise<TokenBundle> {
  const res = await idpCall<{ AuthenticationResult?: AuthenticationResult }>(
    'RespondToAuthChallenge',
    {
      ClientId: CLIENT_ID,
      ChallengeName: 'EMAIL_OTP',
      Session: session,
      ChallengeResponses: {
        USERNAME: email,
        EMAIL_OTP_CODE: code,
      },
    },
  );
  if (!res.AuthenticationResult) {
    throw new AuthError('Unknown', cognitoErrorMessage('Unknown'));
  }
  return toBundle(res.AuthenticationResult, email);
}

/** Exchange the refresh token for fresh access/ID tokens via the
 *  hosted token endpoint. The pool rotates refresh tokens: when the
 *  response carries a new one it replaces the stored token. */
export async function refreshTokens(current: TokenBundle): Promise<TokenBundle> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CLIENT_ID,
    refresh_token: current.refreshToken,
  });
  let res: Response;
  try {
    res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch {
    throw new AuthError('NetworkError', cognitoErrorMessage('NetworkError'));
  }
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || !json.access_token || !json.id_token || !json.expires_in) {
    // invalid_grant here means the refresh token is dead (revoked,
    // rotated past its grace, or the 90-day window closed).
    const code = json.error === 'invalid_grant' ? 'NotAuthorizedException' : 'Unknown';
    throw new AuthError(code, cognitoErrorMessage(code));
  }
  return {
    accessToken: json.access_token,
    idToken: json.id_token,
    refreshToken: json.refresh_token ?? current.refreshToken,
    expiresAt: Date.now() + json.expires_in * 1000,
    email: current.email,
  };
}

/** Best-effort revocation at sign-out; failures are ignored — the
 *  local session is dropped either way. */
export async function revokeRefreshToken(refreshToken: string): Promise<void> {
  const form = new URLSearchParams({
    token: refreshToken,
    client_id: CLIENT_ID,
    token_type_hint: 'refresh_token',
  });
  try {
    await fetch(REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch {
    // Sign-out proceeds regardless.
  }
}

/** True when the access token is expired or inside the skew window
 *  and should be refreshed before use. */
export function accessTokenStale(bundle: TokenBundle, skewMs = 60_000): boolean {
  return Date.now() + skewMs >= bundle.expiresAt;
}

// MARK: - Google sign-in (hosted UI, authorization code + PKCE)

function base64UrlEncode(data: string): string {
  // digestStringAsync returns standard base64; the OAuth layer
  // wants the URL-safe alphabet without padding.
  return data.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return base64UrlEncode(btoa(binary));
}

function base64UrlDecode(segment: string): string {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return atob(padded);
}

/** A PKCE pair: the verifier stays on the device; only its SHA-256
 *  challenge travels in the authorize URL. */
export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const { getRandomBytesAsync, digestStringAsync, CryptoDigestAlgorithm, CryptoEncoding } =
    await import('expo-crypto');
  const verifier = base64UrlEncodeBytes(await getRandomBytesAsync(32));
  const digest = await digestStringAsync(CryptoDigestAlgorithm.SHA256, verifier, {
    encoding: CryptoEncoding.BASE64,
  });
  return { verifier, challenge: base64UrlEncode(digest) };
}

/** The hosted-UI authorize URL that goes straight to Google — the
 *  pool's federated identity for femi.sowems@gmail.com. */
export function googleAuthorizeUrl(challenge: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    identity_provider: 'Google',
    scope: 'openid email profile',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${AUTHORIZE_ENDPOINT}?${params.toString()}`;
}

/** The account email from an ID token's claims (the token endpoint
 *  response carries no email field of its own). */
function emailFromIdToken(idToken: string): string {
  try {
    const payload = JSON.parse(base64UrlDecode(idToken.split('.')[1])) as { email?: string };
    if (payload.email) return payload.email;
  } catch {
    // Fall through to the generic failure below.
  }
  throw new AuthError('Unknown', cognitoErrorMessage('Unknown'));
}

/** Exchange an authorization code for the token bundle. Refresh
 *  afterwards is the same token-endpoint path as email sign-in. */
export async function exchangeAuthCode(code: string, verifier: string): Promise<TokenBundle> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });
  let res: Response;
  try {
    res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch {
    throw new AuthError('NetworkError', cognitoErrorMessage('NetworkError'));
  }
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || !json.access_token || !json.id_token || !json.refresh_token || !json.expires_in) {
    throw new AuthError('Unknown', cognitoErrorMessage('Unknown'));
  }
  return {
    accessToken: json.access_token,
    idToken: json.id_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + json.expires_in * 1000,
    email: emailFromIdToken(json.id_token),
  };
}
