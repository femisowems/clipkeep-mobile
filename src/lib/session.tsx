import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Platform } from 'react-native';

import { deleteAccount as deleteAccountRequest, type TokenProvider } from './api';
import {
  accessTokenStale,
  AuthError,
  createPkcePair,
  exchangeAuthCode,
  googleAuthorizeUrl,
  initiateEmailOtp,
  refreshTokens,
  respondEmailOtp,
  revokeRefreshToken,
  type TokenBundle,
} from './cognito';
import { REDIRECT_URI } from './config';
import { wipeLocalStore } from './db';
import {
  setPendingGoogleVerifier,
  stashGoogleAuthCode,
  subscribeGoogleAuthPending,
  takePendingGoogleAuth,
} from './google-auth-pending';

// Completes a pending hosted-UI redirect on web / app resume.
WebBrowser.maybeCompleteAuthSession();

/**
 * The session: one token bundle, persisted whole in SecureStore
 * (the Mac keeps its session in one Keychain item for the same
 * reason — a rotated refresh token can never be half-written).
 * Restoring is optimistic: a stored bundle means signed-in, and a
 * dead refresh token surfaces as a sign-out on first use.
 */

const SESSION_KEY = 'clipkeep.session.v1';

export type SessionStatus = 'loading' | 'signedOut' | 'signedIn';

interface SessionContextValue {
  status: SessionStatus;
  email: string | null;
  /** Step 1 of email sign-in: send the code. */
  beginEmailOtp: (email: string) => Promise<void>;
  /** Step 2: answer with the code. Signs in on success. */
  completeEmailOtp: (code: string) => Promise<void>;
  /** Abandon a half-finished sign-in. */
  cancelEmailOtp: () => void;
  /** Google sign-in via the hosted UI (code + PKCE). The redirect
   *  returns either through the web auth session or as a system
   *  deep link; both complete through the same drain, and a user
   *  backing out simply never completes — nothing throws for it. */
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  /** Delete the account (and its cloud library) on the server,
   *  then end the session locally. Throws when the server call
   *  fails — the session then stays exactly as it was. */
  deleteAccount: () => Promise<void>;
  /** The API layer's token source (stable identity). */
  tokens: TokenProvider;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/**
 * Session storage. Native keeps the bundle in SecureStore (the
 * device keystore). SecureStore has no web implementation, so on
 * web the bundle falls back to localStorage — the standard web
 * trade-off (any script on the origin can read it), acceptable
 * for the app's own web client; native is unaffected.
 */
const storage = {
  async get(key: string): Promise<string | null> {
    try {
      if (Platform.OS === 'web') return window.localStorage.getItem(key);
      return await SecureStore.getItemAsync(key);
    } catch {
      return null;
    }
  },
  async set(key: string, value: string): Promise<void> {
    try {
      if (Platform.OS === 'web') {
        window.localStorage.setItem(key, value);
        return;
      }
      await SecureStore.setItemAsync(key, value);
    } catch {
      // Storage unavailable: the session lives in memory only.
    }
  },
  async remove(key: string): Promise<void> {
    try {
      if (Platform.OS === 'web') {
        window.localStorage.removeItem(key);
        return;
      }
      await SecureStore.deleteItemAsync(key);
    } catch {
      // Nothing to clean up if storage is unavailable.
    }
  },
};

async function persist(bundle: TokenBundle | null): Promise<void> {
  if (bundle) {
    await storage.set(SESSION_KEY, JSON.stringify(bundle));
  } else {
    await storage.remove(SESSION_KEY);
  }
}

async function restore(): Promise<TokenBundle | null> {
  const raw = await storage.get(SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as TokenBundle;
    if (!parsed.refreshToken || !parsed.accessToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('loading');
  const [email, setEmail] = useState<string | null>(null);
  const bundleRef = useRef<TokenBundle | null>(null);
  const pendingOtpRef = useRef<{ email: string; session: string } | null>(null);
  const refreshInFlightRef = useRef<Promise<TokenBundle> | null>(null);

  const adopt = useCallback(async (bundle: TokenBundle) => {
    bundleRef.current = bundle;
    setEmail(bundle.email);
    setStatus('signedIn');
    await persist(bundle);
  }, []);

  const drop = useCallback(async () => {
    bundleRef.current = null;
    pendingOtpRef.current = null;
    setEmail(null);
    setStatus('signedOut');
    await persist(null);
  }, []);

  /**
   * Complete a Google sign-in once both halves of the handoff are
   * in: the PKCE verifier (set when the flow starts) and the code
   * (delivered by the auth session result or the deep link). A
   * stale or rejected code just stays signed out — the user can
   * retry for a fresh one.
   */
  const drainGoogleAuth = useCallback(async () => {
    const pending = takePendingGoogleAuth();
    if (!pending) return;
    try {
      const bundle = await exchangeAuthCode(pending.code, pending.verifier);
      await adopt(bundle);
    } catch {
      // Stale or rejected code: stay signed out.
    }
  }, [adopt]);

  useEffect(() => {
    const unsubscribe = subscribeGoogleAuthPending(() => {
      void drainGoogleAuth();
    });
    return unsubscribe;
  }, [drainGoogleAuth]);

  useEffect(() => {
    let cancelled = false;
    restore().then((bundle) => {
      if (cancelled) return;
      bundleRef.current = bundle;
      setEmail(bundle?.email ?? null);
      setStatus(bundle ? 'signedIn' : 'signedOut');
      // Cold start from the Google redirect link: the code may
      // already be stashed (see +native-intent) — drain it now.
      void drainGoogleAuth();
    });
    return () => {
      cancelled = true;
    };
  }, [drainGoogleAuth]);

  const refreshNow = useCallback(async (): Promise<TokenBundle> => {
    const current = bundleRef.current;
    if (!current) {
      throw new AuthError('NotAuthorizedException', 'You are signed out.');
    }
    refreshInFlightRef.current ??= (async () => {
      try {
        const next = await refreshTokens(current);
        await adopt(next);
        return next;
      } catch (err) {
        // A dead refresh token ends the session (mirrors the Mac's
        // sign-out on refresh failure — the audit's token-refresh
        // item is about TRANSIENT failures, which fetch errors
        // surface as NetworkError and do not sign out).
        if (err instanceof AuthError && err.code === 'NotAuthorizedException') {
          await drop();
          await wipeLocalStore();
        }
        throw err;
      } finally {
        refreshInFlightRef.current = null;
      }
    })();
    return refreshInFlightRef.current;
  }, [adopt, drop]);

  const tokens = useMemo<TokenProvider>(
    () => ({
      getAccessToken: async () => {
        const current = bundleRef.current;
        if (!current) {
          throw new AuthError('NotAuthorizedException', 'You are signed out.');
        }
        if (!accessTokenStale(current)) return current.accessToken;
        const next = await refreshNow();
        return next.accessToken;
      },
      refreshAccessToken: async () => {
        const next = await refreshNow();
        return next.accessToken;
      },
    }),
    [refreshNow],
  );

  const beginEmailOtp = useCallback(async (rawEmail: string) => {
    const address = rawEmail.trim().toLowerCase();
    const { session } = await initiateEmailOtp(address);
    pendingOtpRef.current = { email: address, session };
  }, []);

  const completeEmailOtp = useCallback(
    async (code: string) => {
      const pending = pendingOtpRef.current;
      if (!pending) {
        throw new AuthError('Unknown', 'Ask for a new code and try again.');
      }
      const bundle = await respondEmailOtp(pending.email, code.trim(), pending.session);
      pendingOtpRef.current = null;
      await adopt(bundle);
    },
    [adopt],
  );

  const cancelEmailOtp = useCallback(() => {
    pendingOtpRef.current = null;
  }, []);

  const signInWithGoogle = useCallback(async () => {
    const { verifier, challenge } = await createPkcePair();
    setPendingGoogleVerifier(verifier);
    const result = await WebBrowser.openAuthSessionAsync(
      googleAuthorizeUrl(challenge),
      REDIRECT_URI,
    );
    if (result.type === 'success') {
      const query = result.url.split('?')[1] ?? '';
      const code = new URLSearchParams(query.split('#')[0]).get('code');
      if (!code) {
        throw new AuthError(
          'Unknown',
          'Something went wrong talking to ClipKeep Cloud. Check your connection and try again.',
        );
      }
      // Completes through the same drain as the deep-link path.
      stashGoogleAuthCode(code);
    }
    // 'cancel' / 'dismiss': on Android the redirect may still be
    // arriving as a system deep link (see +native-intent) — the
    // pending verifier stays in place for it, and the subscription
    // completes the sign-in when the code lands. A genuine cancel
    // simply never completes.
  }, []);

  const signOut = useCallback(async () => {
    const current = bundleRef.current;
    if (current) {
      await revokeRefreshToken(current.refreshToken);
    }
    await wipeLocalStore();
    await drop();
  }, [drop]);

  const deleteAccount = useCallback(async () => {
    // The server-side deletion lands first; only then does the
    // local session end (same wipe + drop as sign-out, minus
    // the token revoke — the account, and its tokens, are
    // already gone). If the request throws, nothing local is
    // touched and the user stays signed in.
    await deleteAccountRequest(tokens);
    await wipeLocalStore();
    await drop();
  }, [tokens, drop]);

  const value = useMemo<SessionContextValue>(
    () => ({
      status,
      email,
      beginEmailOtp,
      completeEmailOtp,
      cancelEmailOtp,
      signInWithGoogle,
      signOut,
      deleteAccount,
      tokens,
    }),
    [
      status,
      email,
      beginEmailOtp,
      completeEmailOtp,
      cancelEmailOtp,
      signInWithGoogle,
      signOut,
      deleteAccount,
      tokens,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error('useSession must be used inside SessionProvider');
  }
  return ctx;
}
