import { Directory, File, Paths } from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

import type { DocumentClip } from './types';

/**
 * Phone-only document clips: the curated type set, where
 * the bytes live, and the lazy bridge to the system viewer.
 *
 * The set is deliberately exact (Femi, Dec 10, 2026:
 * ClipKeep must not accept files it isn't compatible
 * with). Registration in app.json names these MIME types
 * one by one — no application/* wildcard — and intake
 * validates against the same table again, so a share that
 * somehow arrives outside the set is refused with a note,
 * never stored. text/plain, text/csv and text/rtf need no
 * registration line of their own: the existing text/*
 * filter already covers them.
 */

export interface DocumentType {
  /** Stored-file extension for the type. */
  ext: string;
  /** Short tile/detail label (PDF, DOCX, …). */
  label: string;
}

/** The curated document types, by MIME type. This table is
 *  the intake allow-list; app.json registers the same set
 *  (minus the text/*-covered rows) with Android. */
export const DOCUMENT_TYPES: Record<string, DocumentType> = {
  'application/pdf': { ext: 'pdf', label: 'PDF' },
  'application/msword': { ext: 'doc', label: 'DOC' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    ext: 'docx',
    label: 'DOCX',
  },
  'application/vnd.ms-excel': { ext: 'xls', label: 'XLS' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    ext: 'xlsx',
    label: 'XLSX',
  },
  'application/vnd.ms-powerpoint': { ext: 'ppt', label: 'PPT' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    ext: 'pptx',
    label: 'PPTX',
  },
  'text/plain': { ext: 'txt', label: 'TXT' },
  'text/csv': { ext: 'csv', label: 'CSV' },
  'application/rtf': { ext: 'rtf', label: 'RTF' },
  'text/rtf': { ext: 'rtf', label: 'RTF' },
};

/** Extension → canonical MIME type, for shares whose sender
 *  reports no type (or the generic octet-stream) but whose
 *  file name carries a curated extension. The stored type
 *  is always the canonical one, so Open hands the viewer a
 *  real type either way. */
const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  rtf: 'application/rtf',
};

export interface ResolvedDocumentType extends DocumentType {
  mimeType: string;
}

/** Resolve a shared file to a curated document type, or
 *  null when it is outside the set. The reported MIME type
 *  wins; the extension is only consulted when the sender
 *  reported nothing usable — a file that claims to be,
 *  say, an APK is refused whatever its name says. */
export function resolveDocumentType(
  mimeType: string | null | undefined,
  fileName: string | null | undefined,
): ResolvedDocumentType | null {
  const mime = (mimeType ?? '').toLowerCase().split(';')[0].trim();
  const byMime = DOCUMENT_TYPES[mime];
  if (byMime) return { ...byMime, mimeType: mime };
  if (mime && mime !== 'application/octet-stream') return null;
  const ext = fileName?.split('.').pop()?.toLowerCase() ?? '';
  const canonical = MIME_BY_EXT[ext];
  if (!canonical) return null;
  return { ...DOCUMENT_TYPES[canonical], mimeType: canonical };
}

/** The tile/detail type label for a stored document. */
export function documentTypeLabel(clip: DocumentClip): string {
  return DOCUMENT_TYPES[clip.document.mimeType]?.label ?? 'File';
}

/** The intake size cap: 200 MB, the video cap — one number
 *  for "a shared file ClipKeep keeps a copy of", protecting
 *  the phone from a huge share silently doubling its
 *  footprint while covering the realistic document range
 *  (even a scanned-contract PDF is tens of MB). A refused
 *  share gets a note (capture.ts), never silence. */
export const MAX_DOCUMENT_BYTES = 200 * 1024 * 1024;

export function documentsDir(): Directory {
  return new Directory(Paths.document, 'clipkeep-files');
}

/** Where one stored document's bytes live on this device.
 *  The stored name is the clip id plus its extension,
 *  minted at intake — never the shared name, which can
 *  carry path separators and collides freely. */
export function localDocumentFile(storedName: string): File {
  return new File(documentsDir(), storedName);
}

export function localDocumentUri(clip: DocumentClip): string | null {
  try {
    const file = localDocumentFile(clip.document.file);
    return file.exists ? file.uri : null;
  } catch {
    return null;
  }
}

/** Delete a stored document's bytes (its record is going
 *  away — delete, history trim, clear, sign-out wipe).
 *  Fail-soft: a leftover file is wasted space, never a
 *  crash. */
export function deleteLocalDocumentFile(storedName: string): void {
  try {
    const file = localDocumentFile(storedName);
    if (file.exists) file.delete();
  } catch {
    // Already gone or unreadable — nothing to clean up.
  }
}

// MARK: - Opening in the system viewer

interface IntentLauncherLike {
  startActivityAsync: (
    action: string,
    params: { data?: string; type?: string; flags?: number },
  ) => Promise<unknown>;
}

let launcherCache: IntentLauncherLike | null | undefined;

function loadIntentLauncher(): IntentLauncherLike | null {
  if (launcherCache !== undefined) return launcherCache;
  // Probe before requiring (launch crash, Dec 10, 2026):
  // expo-intent-launcher's entry calls requireNativeModule
  // as it evaluates, and a lazy require after bundle load
  // is NOT protected by try/catch — Metro reports the throw
  // as fatal instead of rethrowing it. The module only
  // exists in binaries built after it was added, so older
  // installs read "unavailable" and Open explains itself.
  if (!requireOptionalNativeModule('ExpoIntentLauncher')) {
    launcherCache = null;
    return launcherCache;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    launcherCache = require('expo-intent-launcher') as IntentLauncherLike;
  } catch {
    launcherCache = null;
  }
  return launcherCache;
}

export type OpenDocumentResult =
  | { status: 'opened' }
  | { status: 'unavailable'; message: string }
  | { status: 'failed'; message: string };

/** Hand a stored document to the system viewer (Android
 *  ACTION_VIEW with a content URI + read grant). Explicit
 *  tap only — nothing here runs at intake or render. The
 *  content URI comes from expo-file-system's legacy entry
 *  (same native module the app already carries); the
 *  intent itself needs expo-intent-launcher, probed above. */
export async function openDocument(clip: DocumentClip): Promise<OpenDocumentResult> {
  const uri = localDocumentUri(clip);
  if (!uri) {
    return { status: 'failed', message: "That document's file is missing on this phone." };
  }
  if (Platform.OS !== 'android') {
    return {
      status: 'unavailable',
      message: 'Opening documents needs the Android app build.',
    };
  }
  const launcher = loadIntentLauncher();
  if (!launcher) {
    return {
      status: 'unavailable',
      message: 'Opening documents arrives with the next app build.',
    };
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const legacy = require('expo-file-system/legacy') as {
      getContentUriAsync: (fileUri: string) => Promise<string>;
    };
    const contentUri = await legacy.getContentUriAsync(uri);
    await launcher.startActivityAsync('android.intent.action.VIEW', {
      data: contentUri,
      type: clip.document.mimeType,
      // Intent.FLAG_GRANT_READ_URI_PERMISSION
      flags: 1,
    });
    return { status: 'opened' };
  } catch {
    return {
      status: 'failed',
      message: `No app on this phone could open that ${documentTypeLabel(clip)}.`,
    };
  }
}
