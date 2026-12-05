import * as SecureStore from 'expo-secure-store';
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

import type { TokenProvider } from './api';
import {
  accessTokenStale,
  AuthError,
  initiateEmailOtp,
  refreshTokens,
  respondEmailOtp,
  revokeRefreshToken,
  type TokenBundle,
} from './cognito';
import { wipeLocalStore } from './db';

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
  signOut: () => Promise<void>;
  /** The API layer's token source (stable identity). */
  tokens: TokenProvider;
}

const SessionContext = createContext<SessionContextValue | null>(null);

async function persist(bundle: TokenBundle | null): Promise<void> {
  try {
    if (bundle) {
      await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(bundle));
    } else {
      await SecureStore.deleteItemAsync(SESSION_KEY);
    }
  } catch {
    // SecureStore is unavailable on web; the session then lives in
    // memory only for this run.
  }
}

async function restore(): Promise<TokenBundle | null> {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_KEY);
    if (!raw) return null;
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

  useEffect(() => {
    let cancelled = false;
    restore().then((bundle) => {
      if (cancelled) return;
      bundleRef.current = bundle;
      setEmail(bundle?.email ?? null);
      setStatus(bundle ? 'signedIn' : 'signedOut');
    });
    return () => {
      cancelled = true;
    };
  }, []);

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

  const signOut = useCallback(async () => {
    const current = bundleRef.current;
    if (current) {
      await revokeRefreshToken(current.refreshToken);
    }
    await wipeLocalStore();
    await drop();
  }, [drop]);

  const value = useMemo<SessionContextValue>(
    () => ({
      status,
      email,
      beginEmailOtp,
      completeEmailOtp,
      cancelEmailOtp,
      signOut,
      tokens,
    }),
    [status, email, beginEmailOtp, completeEmailOtp, cancelEmailOtp, signOut, tokens],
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
