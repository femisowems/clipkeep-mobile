import { requireOptionalNativeModule } from 'expo-modules-core';

/**
 * The manual-add picker bridges (Dec 10, 2026), behind
 * structural types and the PR #70 probe-before-require
 * shape, so this code ships over the air to binaries built
 * before the picker modules existed and simply reports
 * "unavailable" there. Image, video, and file picking
 * switch on with the next native build (the packages and
 * the image-picker config plugin are in package.json /
 * app.json for it); Expo Go already bundles both modules,
 * so picking works there today. No OTA can add a native
 * module to an installed binary.
 *
 * The probe BEFORE the require is load-bearing (see
 * biometrics.ts): each package's entry calls
 * requireNativeModule as it evaluates, which throws when
 * the binary lacks the module, and Metro's guarded loader
 * turns that throw into a fatal error a try/catch never
 * sees. Note the image picker's native name is
 * ExponentImagePicker, not ExpoImagePicker.
 */

export interface PickedMediaAsset {
  uri: string;
  width?: number;
  height?: number;
  fileName?: string | null;
  mimeType?: string | null;
  fileSize?: number;
  duration?: number | null;
}

export interface PickedDocumentAsset {
  uri: string;
  name: string;
  size?: number;
  mimeType?: string | null;
}

export type PickResult<T> =
  | { status: 'picked'; asset: T }
  | { status: 'canceled' }
  | { status: 'unavailable' }
  | { status: 'failed'; message: string };

interface ImagePickerLike {
  launchImageLibraryAsync(options: {
    mediaTypes: string[];
    allowsMultipleSelection?: boolean;
    quality?: number;
  }): Promise<{ canceled: boolean; assets: PickedMediaAsset[] | null }>;
}

interface DocumentPickerLike {
  getDocumentAsync(options: {
    type: string[];
    multiple?: boolean;
    copyToCacheDirectory?: boolean;
  }): Promise<{ canceled: boolean; assets: PickedDocumentAsset[] | null }>;
}

let imagePickerModule: ImagePickerLike | null | undefined;
let documentPickerModule: DocumentPickerLike | null | undefined;

/** Whether this binary carries the media picker at all —
 *  probed without requiring the package, so the sheet can
 *  label the tiles honestly on older installs. */
export function mediaPickerAvailable(): boolean {
  return requireOptionalNativeModule('ExponentImagePicker') != null;
}

/** Whether this binary carries the document picker. */
export function documentPickerAvailable(): boolean {
  return requireOptionalNativeModule('ExpoDocumentPicker') != null;
}

function loadImagePicker(): ImagePickerLike | null {
  if (imagePickerModule !== undefined) return imagePickerModule;
  if (!mediaPickerAvailable()) {
    imagePickerModule = null;
    return imagePickerModule;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    imagePickerModule = require('expo-image-picker') as ImagePickerLike;
  } catch {
    imagePickerModule = null;
  }
  return imagePickerModule;
}

function loadDocumentPicker(): DocumentPickerLike | null {
  if (documentPickerModule !== undefined) return documentPickerModule;
  if (!documentPickerAvailable()) {
    documentPickerModule = null;
    return documentPickerModule;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    documentPickerModule = require('expo-document-picker') as DocumentPickerLike;
  } catch {
    documentPickerModule = null;
  }
  return documentPickerModule;
}

async function pickMedia(
  mediaType: 'images' | 'videos',
): Promise<PickResult<PickedMediaAsset>> {
  const mod = loadImagePicker();
  if (!mod) return { status: 'unavailable' };
  try {
    const result = await mod.launchImageLibraryAsync({
      mediaTypes: [mediaType],
      allowsMultipleSelection: false,
      quality: 1,
    });
    if (result.canceled || !result.assets?.[0]) return { status: 'canceled' };
    return { status: 'picked', asset: result.assets[0] };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't open the picker. ${detail.slice(0, 120)}` };
  }
}

export function pickImage(): Promise<PickResult<PickedMediaAsset>> {
  return pickMedia('images');
}

export function pickVideo(): Promise<PickResult<PickedMediaAsset>> {
  return pickMedia('videos');
}

/** The document picker, restricted to the curated type set
 *  the caller passes (document.ts's table — the same
 *  allow-list intake validates against, so the picker can
 *  never offer a file intake would refuse). */
export async function pickDocument(
  mimeTypes: string[],
): Promise<PickResult<PickedDocumentAsset>> {
  const mod = loadDocumentPicker();
  if (!mod) return { status: 'unavailable' };
  try {
    const result = await mod.getDocumentAsync({
      type: mimeTypes,
      multiple: false,
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets?.[0]) return { status: 'canceled' };
    return { status: 'picked', asset: result.assets[0] };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return { status: 'failed', message: `Couldn't open the picker. ${detail.slice(0, 120)}` };
  }
}
