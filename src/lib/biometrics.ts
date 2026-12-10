/**
 * The vault gate's native bridges (Dec 10, 2026), loaded the
 * way network.ts loads expo-network: a lazy require inside a
 * try/catch behind structural types, so this code ships over
 * the air to binaries built before the modules existed and
 * simply reports "unavailable" there. Biometrics and screen
 * capture switch on with the next native build — no OTA can
 * add a native module to an installed binary.
 */

interface LocalAuthenticationLike {
  hasHardwareAsync(): Promise<boolean>;
  isEnrolledAsync(): Promise<boolean>;
  authenticateAsync(options?: {
    promptMessage?: string;
    fallbackLabel?: string;
    disableDeviceFallback?: boolean;
  }): Promise<{ success: boolean }>;
}

let authModule: LocalAuthenticationLike | null | undefined;

function loadLocalAuthentication(): LocalAuthenticationLike | null {
  if (authModule !== undefined) return authModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    authModule = require('expo-local-authentication') as LocalAuthenticationLike;
  } catch {
    authModule = null;
  }
  return authModule;
}

/** Whether this binary + device can offer a biometric prompt
 *  at all (module present, hardware present, a fingerprint or
 *  face enrolled). */
export async function biometricAvailable(): Promise<boolean> {
  const mod = loadLocalAuthentication();
  if (!mod) return false;
  try {
    return (await mod.hasHardwareAsync()) && (await mod.isEnrolledAsync());
  } catch {
    return false;
  }
}

export type BiometricResult = 'unlocked' | 'failed' | 'unavailable';

/** One biometric prompt. 'unavailable' means the prompt could
 *  not be offered (old binary, no hardware, nothing enrolled)
 *  — the gate falls back to the passphrase, never to open. */
export async function biometricUnlock(promptMessage: string): Promise<BiometricResult> {
  const mod = loadLocalAuthentication();
  if (!mod) return 'unavailable';
  try {
    if (!(await mod.hasHardwareAsync()) || !(await mod.isEnrolledAsync())) {
      return 'unavailable';
    }
    // No device-PIN fallback: the vault PIN is the fallback,
    // and an OS PIN prompt here would blur the two.
    const result = await mod.authenticateAsync({
      promptMessage,
      disableDeviceFallback: true,
    });
    return result.success ? 'unlocked' : 'failed';
  } catch {
    return 'failed';
  }
}

interface ScreenCaptureLike {
  preventScreenCaptureAsync(): Promise<void>;
  allowScreenCaptureAsync(): Promise<void>;
}

let captureModule: ScreenCaptureLike | null | undefined;

function loadScreenCapture(): ScreenCaptureLike | null {
  if (captureModule !== undefined) return captureModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    captureModule = require('expo-screen-capture') as ScreenCaptureLike;
  } catch {
    captureModule = null;
  }
  return captureModule;
}

/** Best-effort screenshot / screen-recording block while a
 *  Protected room is on screen. Silently a no-op on binaries
 *  without the module. */
export async function setScreenCaptureBlocked(blocked: boolean): Promise<void> {
  const mod = loadScreenCapture();
  if (!mod) return;
  try {
    if (blocked) await mod.preventScreenCaptureAsync();
    else await mod.allowScreenCaptureAsync();
  } catch {
    // Best effort only — a failure here never blocks the room.
  }
}
