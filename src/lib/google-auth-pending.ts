/**
 * The Google sign-in handoff. The hosted-UI redirect comes back as
 * the clipkeep://auth deep link, which Android may deliver to the
 * app as a system link instead of returning it to the web auth
 * session that asked for it — so the PKCE verifier and the returned
 * code meet here, in module state. Whichever path delivers the
 * code (the auth session's result, or +native-intent's stash when
 * the router receives the link), the session layer drains the pair
 * and completes the sign-in exactly once.
 */

let pendingVerifier: string | null = null;
let stashedCode: string | null = null;
let handledCode: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((fn) => {
    fn();
  });
}

/** Called by signInWithGoogle before the browser opens. */
export function setPendingGoogleVerifier(verifier: string): void {
  pendingVerifier = verifier;
  emit();
}

/** Called with the authorization code from either return path. */
export function stashGoogleAuthCode(code: string): void {
  stashedCode = code;
  emit();
}

/**
 * Take the verifier+code pair for exchange, exactly once per code.
 * Returns null when either half is missing, or when the code was
 * already handled (both return paths can fire for one sign-in, and
 * authorization codes are single-use).
 */
export function takePendingGoogleAuth(): { verifier: string; code: string } | null {
  if (!pendingVerifier || !stashedCode || handledCode === stashedCode) return null;
  const pair = { verifier: pendingVerifier, code: stashedCode };
  handledCode = stashedCode;
  pendingVerifier = null;
  stashedCode = null;
  return pair;
}

/** Subscribe to either half arriving; returns the unsubscribe. */
export function subscribeGoogleAuthPending(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
