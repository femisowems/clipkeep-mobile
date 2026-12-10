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

import { pullAll, pushPending } from './api';
import { captureClipboard, type CaptureResult } from './capture';
import {
  enforceHistoryLimit,
  getHistoryLimit,
  getSwipePrivateHintSeen,
  setSwipePrivateHintSeen,
  type ClipRoom,
} from './db';
import { useSession } from './session';
import { useVault } from './vault';

/**
 * The capture state, lifted out of the Gallery when the
 * capture action moved into the integrated bottom bar
 * (Variation C, Dec 10, 2026): the bar is app chrome on
 * both screens, so the arm, the in-flight flag, the
 * feedback note, and the swipe hint live here — one
 * instance, whichever screen is showing. The Gallery
 * registers a capture handler to reload / flash the clip;
 * everything else (clipboard read, room routing, sync,
 * note wording) is exactly the Gallery's old capture().
 */

export interface CaptureEvent {
  /** Monotonic — the Gallery reacts once per event. */
  seq: number;
  /** 'saved' lands a clip (flash it if it's in the open
   *  grid); 'refresh' is the post-sync reload. */
  kind: 'saved' | 'refresh';
  clipId: string | null;
  room: ClipRoom | null;
}

interface CaptureContextValue {
  /** The private-save arm (swipe the capture action right):
   *  one-shot — the next save is born into the Private room. */
  armed: boolean;
  capturing: boolean;
  /** The latest action note, shown above the bar. */
  note: string | null;
  setNote: (note: string | null) => void;
  /** The swipe hint retires after the first successful arm;
   *  the chevrons on the button stay as the affordance. */
  showSwipeHint: boolean;
  armPrivateSave: () => void;
  disarmPrivateSave: () => void;
  capture: () => Promise<void>;
  /** A manual add from the bottom sheet (Manual Add
   *  Variation B): runs the sheet's save with the current
   *  arm, then the same land/flash/sync/note sequence as a
   *  clipboard capture. The arm is one-shot and clears
   *  only on a save — a duplicate, a refused credential,
   *  or a picker cancellation leaves it armed, as does
   *  closing the sheet without adding. `localOnlyLabel`
   *  ('videos' / 'documents') keeps the note honest for
   *  kinds that sync only from the Private room. Returns the result so the
   *  sheet can close on a save and explain anything else
   *  inline. */
  addManual: (
    run: (armed: boolean) => Promise<CaptureResult>,
    options?: { localOnlyLabel?: string },
  ) => Promise<CaptureResult>;
  /** The Gallery registers here to reload / flash the
   *  landed clip; called synchronously from capture(). */
  registerCaptureHandler: (handler: ((event: CaptureEvent) => void) | null) => void;
}

const CaptureContext = createContext<CaptureContextValue | null>(null);

export function CaptureProvider({ children }: { children: ReactNode }) {
  const { tokens } = useSession();
  const vault = useVault();
  const [armed, setArmed] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [showSwipeHint, setShowSwipeHint] = useState(false);
  const seqRef = useRef(0);
  const handlerRef = useRef<((event: CaptureEvent) => void) | null>(null);
  const capturingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void getSwipePrivateHintSeen().then((seen) => {
      if (!cancelled) setShowSwipeHint(!seen);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const armPrivateSave = useCallback(() => {
    if (vault.protectedRooms === 'none') {
      setNote('Protected rooms are off — turn one on in Settings → Privacy.');
      return;
    }
    setArmed(true);
    if (showSwipeHint) {
      setShowSwipeHint(false);
      void setSwipePrivateHintSeen(true);
    }
  }, [showSwipeHint, vault.protectedRooms]);

  const disarmPrivateSave = useCallback(() => setArmed(false), []);

  const registerCaptureHandler = useCallback(
    (handler: ((event: CaptureEvent) => void) | null) => {
      handlerRef.current = handler;
    },
    [],
  );

  const emit = useCallback((kind: CaptureEvent['kind'], clipId: string | null, room: ClipRoom | null) => {
    seqRef.current += 1;
    handlerRef.current?.({ seq: seqRef.current, kind, clipId, room });
  }, []);

  /** Push, pull, retention — the Gallery's doSync minus the
   *  reload (the Gallery reloads off the capture event).
   *  Returns false on failure, including a push pass that
   *  left items behind, so a "synced ✓" note never
   *  overclaims. */
  const syncAfterCapture = useCallback(async (): Promise<boolean> => {
    try {
      const summary = await pushPending(tokens);
      await pullAll(tokens);
      const trimmed = await enforceHistoryLimit(await getHistoryLimit());
      if (trimmed > 0) await pushPending(tokens);
      return summary.failed === 0;
    } catch {
      return false;
    }
  }, [tokens]);

  const capture = useCallback(async () => {
    if (capturingRef.current) return;
    capturingRef.current = true;
    setCapturing(true);
    setNote(null);
    const protect = armed;
    setArmed(false);
    try {
      const result = await captureClipboard({ protect });
      if (result.status === 'saved') {
        // Land first (reload + flash in the Gallery), sync
        // second — the clip is visible before the network
        // round-trip, exactly as when capture lived there.
        emit('saved', result.clip.id, result.room ?? null);
        const ok = await syncAfterCapture();
        emit('refresh', null, null);
        if (result.room) {
          // A protected save doesn't land in the open grid —
          // it lands in its room. Say where it went.
          setNote(
            result.room === 'sensitive'
              ? ok
                ? 'Saved to your Sensitive room — synced encrypted ✓'
                : 'Saved to your Sensitive room — will sync encrypted.'
              : ok
                ? 'Saved privately to your Vault — synced encrypted ✓'
                : 'Saved privately to your Vault.',
          );
        } else {
          setNote(
            ok ? 'Saved and synced ✓' : 'Saved on this phone — will sync when you reconnect.',
          );
        }
      } else if (result.status === 'duplicate') {
        setNote("That's already your newest clip.");
      } else if (result.status === 'excluded') {
        setNote(result.message);
      } else if (result.status === 'empty') {
        setNote('Nothing to save — copy something first.');
      } else {
        setNote(result.message);
      }
    } finally {
      capturingRef.current = false;
      setCapturing(false);
    }
  }, [armed, emit, syncAfterCapture]);


  const addManual = useCallback(
    async (
      run: (armed: boolean) => Promise<CaptureResult>,
      options?: { localOnlyLabel?: string },
    ): Promise<CaptureResult> => {
      if (capturingRef.current) {
        return { status: 'failed', message: 'A save is already in progress.' };
      }
      capturingRef.current = true;
      setCapturing(true);
      setNote(null);
      try {
        const result = await run(armed);
        if (result.status === 'saved') {
          setArmed(false);
          emit('saved', result.clip.id, result.room ?? null);
          const ok = await syncAfterCapture();
          emit('refresh', null, null);
          const localOnly = options?.localOnlyLabel;
          if (result.room === 'sensitive') {
            setNote(
              ok
                ? 'Saved to your Sensitive room — synced encrypted ✓'
                : 'Saved to your Sensitive room — will sync encrypted.',
            );
          } else if (result.room === 'private') {
            setNote(
              ok
                ? 'Saved privately to your Vault — synced encrypted ✓'
                : 'Saved privately to your Vault.',
            );
          } else if (localOnly) {
            setNote(`Saved on this phone — ${localOnly} sync only from the Private vault.`);
          } else {
            setNote(
              ok ? 'Saved and synced ✓' : 'Saved on this phone — will sync when you reconnect.',
            );
          }
        }
        return result;
      } finally {
        capturingRef.current = false;
        setCapturing(false);
      }
    },
    [armed, emit, syncAfterCapture],
  );

  const value = useMemo<CaptureContextValue>(
    () => ({
      armed,
      capturing,
      note,
      setNote,
      showSwipeHint,
      armPrivateSave,
      disarmPrivateSave,
      capture,
      addManual,
      registerCaptureHandler,
    }),
    [
      armed,
      capturing,
      note,
      showSwipeHint,
      armPrivateSave,
      disarmPrivateSave,
      capture,
      addManual,
      registerCaptureHandler,
    ],
  );

  return <CaptureContext.Provider value={value}>{children}</CaptureContext.Provider>;
}

export function useCapture(): CaptureContextValue {
  const ctx = useContext(CaptureContext);
  if (!ctx) {
    throw new Error('useCapture must be used inside CaptureProvider');
  }
  return ctx;
}
