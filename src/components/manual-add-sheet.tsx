import { useEffect, useRef, useState, type ComponentProps } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  type ScrollViewInstance,
  View,
} from 'react-native';
import { SymbolView } from 'expo-symbols';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { KindColors, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  captureManualColor,
  captureManualLink,
  captureManualSnippet,
  captureManualText,
  captureSharedDocument,
  captureSharedImage,
  captureSharedVideo,
  normalizeHexColor,
  normalizeManualLink,
  type CaptureResult,
} from '@/lib/capture';
import { useCapture } from '@/lib/capture-context';
import { DOCUMENT_TYPES } from '@/lib/document';
import {
  documentPickerAvailable,
  mediaPickerAvailable,
  pickDocument,
  pickImage,
  pickVideo,
} from '@/lib/pickers';

/**
 * Manual Add Variation B (Dec 10, 2026): tapping the centre
 * + opens this bottom sheet instead of saving the clipboard
 * outright. "Save clipboard" stays as the primary row at
 * the top — the old tap, one tap further — and a grid of
 * manual kinds sits under it: Text, Image, File, Colour,
 * Link, Video, Snippet. Text-like kinds open a composer
 * inside the sheet; Image, Video, and File go straight to
 * the system picker.
 *
 * Armed (swipe the + right first): the sheet wears vault
 * mustard with a Private banner, and every add lands in
 * the Private room — text included — then the arm clears
 * (one-shot). The arm is explicit intent: it wins over
 * secret detection and "Exclude passwords" (Session 14,
 * step 19). Closing the sheet
 * without adding, or cancelling a picker, leaves the arm
 * in place until a save lands or it is swiped away.
 *
 * Picker tiles on a binary built before the picker modules
 * existed say so honestly ("Needs the next app build")
 * instead of crashing; every other kind works over the
 * air. Expo Go bundles both pickers, so they work there.
 */

type ManualKind = 'text' | 'image' | 'file' | 'color' | 'link' | 'video' | 'snippet';
type ComposerKind = 'text' | 'link' | 'color' | 'snippet';

const TILES: {
  kind: ManualKind;
  label: string;
  icon: ComponentProps<typeof SymbolView>['name'];
  tint: string;
}[] = [
  {
    kind: 'text',
    label: 'Text',
    icon: { ios: 'textformat', android: 'text_fields', web: 'text_fields' },
    tint: KindColors.text,
  },
  {
    kind: 'image',
    label: 'Image',
    icon: { ios: 'photo', android: 'image', web: 'image' },
    tint: KindColors.image,
  },
  {
    kind: 'file',
    label: 'File',
    icon: { ios: 'doc', android: 'description', web: 'description' },
    tint: KindColors.file,
  },
  {
    kind: 'color',
    label: 'Colour',
    icon: { ios: 'paintpalette', android: 'palette', web: 'palette' },
    tint: '#0F766E',
  },
  {
    kind: 'link',
    label: 'Link',
    icon: { ios: 'link', android: 'link', web: 'link' },
    tint: KindColors.link,
  },
  {
    kind: 'video',
    label: 'Video',
    icon: { ios: 'video', android: 'smart_display', web: 'smart_display' },
    tint: KindColors.video,
  },
  {
    kind: 'snippet',
    label: 'Snippet',
    icon: { ios: 'bolt', android: 'format_quote', web: 'format_quote' },
    tint: '#D97706',
  },
];

const SWATCHES = [
  '#E4572E',
  '#E8912D',
  '#E9A13B',
  '#0E7C6F',
  '#387A6F',
  '#0F766E',
  '#2563EB',
  '#5B5BD6',
  '#8B5CF6',
  '#E0526E',
  '#12211D',
  '#F7FAF8',
];

function resultMessage(result: CaptureResult): string {
  switch (result.status) {
    case 'duplicate':
      return "That's already your newest clip.";
    case 'empty':
      return 'Nothing to save there.';
    case 'excluded':
    case 'failed':
      return result.message;
    default:
      return '';
  }
}

export function ManualAddSheet({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { armed, capturing, capture, addManual } = useCapture();
  const [composer, setComposer] = useState<ComposerKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState<ManualKind | null>(null);
  // Android's transparent Modal does not resize for the
  // keyboard, and KeyboardAvoidingView alone left the
  // composers covered (Session 14, steps 8–9). Track the
  // keyboard height and lift the sheet by it ourselves;
  // iOS keeps the padding behaviour below.
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  useEffect(() => {
    const show = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      (event) => setKeyboardHeight(event.endCoordinates.height),
    );
    const hide = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboardHeight(0),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const mediaAvailable = mediaPickerAvailable();
  const documentAvailable = documentPickerAvailable();

  const close = () => {
    setComposer(null);
    setError(null);
    onClose();
  };

  const saveClipboard = () => {
    close();
    void capture();
  };

  /** Run a manual save through CaptureProvider; close on a
   *  save, explain anything else inline and stay open (the
   *  arm survives a non-save). */
  const runSave = async (
    run: (armedNow: boolean) => Promise<CaptureResult>,
    localOnlyLabel?: string,
  ) => {
    const result = await addManual(run, { localOnlyLabel });
    if (result.status === 'saved') {
      close();
    } else {
      setError(resultMessage(result));
    }
  };

  const optionsFor = (armedNow: boolean) => ({
    protect: armedNow,
    privateRoom: armedNow,
  });

  const pickAndSave = async (kind: 'image' | 'video' | 'file') => {
    setError(null);
    setPicking(kind);
    try {
      if (kind === 'image') {
        const picked = await pickImage();
        if (picked.status === 'canceled') return;
        if (picked.status === 'unavailable') {
          setError('Image picking needs the next app build — it is not in this install yet.');
          return;
        }
        if (picked.status === 'failed') {
          setError(picked.message);
          return;
        }
        const asset = picked.asset;
        await runSave((armedNow) =>
          captureSharedImage(
            {
              path: asset.uri,
              mimeType: asset.mimeType,
              fileName: asset.fileName,
              width: asset.width,
              height: asset.height,
            },
            optionsFor(armedNow),
          ),
        );
      } else if (kind === 'video') {
        const picked = await pickVideo();
        if (picked.status === 'canceled') return;
        if (picked.status === 'unavailable') {
          setError('Video picking needs the next app build — it is not in this install yet.');
          return;
        }
        if (picked.status === 'failed') {
          setError(picked.message);
          return;
        }
        const asset = picked.asset;
        await runSave(
          (armedNow) =>
            captureSharedVideo(
              { path: asset.uri, mimeType: asset.mimeType, fileName: asset.fileName },
              optionsFor(armedNow),
            ),
          'videos',
        );
      } else {
        const picked = await pickDocument(Object.keys(DOCUMENT_TYPES));
        if (picked.status === 'canceled') return;
        if (picked.status === 'unavailable') {
          setError('File picking needs the next app build — it is not in this install yet.');
          return;
        }
        if (picked.status === 'failed') {
          setError(picked.message);
          return;
        }
        const asset = picked.asset;
        await runSave(
          (armedNow) =>
            captureSharedDocument(
              { path: asset.uri, mimeType: asset.mimeType, fileName: asset.name },
              optionsFor(armedNow),
            ),
          'documents',
        );
      }
    } finally {
      setPicking(null);
    }
  };

  const tilePress = (kind: ManualKind) => {
    if (capturing || picking) return;
    setError(null);
    if (kind === 'image' || kind === 'video' || kind === 'file') {
      void pickAndSave(kind);
    } else {
      setComposer(kind);
    }
  };

  const tileUnavailable = (kind: ManualKind): boolean =>
    (kind === 'image' || kind === 'video') && !mediaAvailable
      ? true
      : kind === 'file' && !documentAvailable;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={close}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[
          styles.root,
          Platform.OS === 'android' && keyboardHeight > 0
            ? { paddingBottom: keyboardHeight }
            : null,
        ]}>
        <Pressable
          style={styles.backdrop}
          onPress={close}
          accessibilityRole="button"
          accessibilityLabel="Close add sheet"
        />
        <View
          accessibilityViewIsModal
          accessibilityLabel={armed ? 'Add a clip privately' : 'Add a clip'}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.surface,
              borderTopColor: armed ? theme.vault : theme.border,
              paddingBottom: Math.max(insets.bottom, Spacing.three),
            },
          ]}>
          <View style={[styles.grabber, { backgroundColor: theme.border }]} />
          <View style={styles.header}>
            {composer ? (
              <Pressable
                onPress={() => {
                  setComposer(null);
                  setError(null);
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Back to add options"
                style={styles.headerButton}>
                <SymbolView
                  name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }}
                  size={20}
                  tintColor={theme.text}
                />
              </Pressable>
            ) : (
              <View style={styles.headerButton} />
            )}
            <ThemedText type="subtitle" style={styles.title}>
              {composer
                ? composerTitle(composer)
                : armed
                  ? 'Add privately'
                  : 'Add a clip'}
            </ThemedText>
            <Pressable
              onPress={close}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={styles.headerButton}>
              <SymbolView
                name={{ ios: 'xmark', android: 'close', web: 'close' }}
                size={18}
                tintColor={theme.textSecondary}
              />
            </Pressable>
          </View>

          {armed ? (
            <View
              style={[styles.privateBanner, { backgroundColor: theme.vault }]}
              accessibilityLabel="Private. This add lands in your Vault, then the private arm clears.">
              <SymbolView
                name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                size={16}
                tintColor={theme.onVault}
              />
              <ThemedText style={[styles.privateBannerText, { color: theme.onVault }]}>
                Private — lands in your Vault, then the arm clears.
              </ThemedText>
            </View>
          ) : null}

          {error ? (
            <ThemedText
              type="small"
              style={[styles.error, { color: theme.danger }]}
              accessibilityLiveRegion="polite">
              {error}
            </ThemedText>
          ) : null}

          {composer ? (
            <Composer
              key={composer}
              kind={composer}
              armed={armed}
              busy={capturing}
              onSave={(raw) => {
                setError(null);
                void runSave((armedNow) => {
                  const options = optionsFor(armedNow);
                  switch (composer) {
                    case 'text':
                      return captureManualText(raw, options);
                    case 'link':
                      return captureManualLink(raw, options);
                    case 'color':
                      return captureManualColor(raw, options);
                    case 'snippet':
                      return captureManualSnippet(raw, options);
                  }
                });
              }}
            />
          ) : (
            <ScrollView showsVerticalScrollIndicator={false}>
              <Pressable
                onPress={saveClipboard}
                disabled={capturing}
                accessibilityRole="button"
                accessibilityLabel={armed ? 'Save clipboard to Private' : 'Save clipboard'}
                accessibilityHint="Saves whatever is on the clipboard right now"
                style={({ pressed }) => [
                  styles.clipboardRow,
                  { backgroundColor: armed ? theme.vault : theme.primary },
                  pressed && styles.pressed,
                ]}>
                <SymbolView
                  name={
                    armed
                      ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                      : { ios: 'doc.on.clipboard', android: 'content_copy', web: 'content_copy' }
                  }
                  size={20}
                  tintColor={armed ? theme.onVault : theme.onPrimary}
                />
                <View style={styles.clipboardText}>
                  <ThemedText
                    style={[
                      styles.clipboardTitle,
                      { color: armed ? theme.onVault : theme.onPrimary },
                    ]}>
                    Save clipboard
                  </ThemedText>
                  <ThemedText
                    type="small"
                    style={{ color: armed ? theme.onVault : theme.onPrimary, opacity: 0.85 }}>
                    {armed
                      ? 'The current clipboard, into your Vault'
                      : 'Whatever you copied last'}
                  </ThemedText>
                </View>
              </Pressable>

              <View style={styles.grid}>
                {TILES.map((tile) => {
                  const unavailable = tileUnavailable(tile.kind);
                  return (
                    <Pressable
                      key={tile.kind}
                      onPress={() => tilePress(tile.kind)}
                      disabled={capturing || picking !== null}
                      accessibilityRole="button"
                      accessibilityLabel={`Add ${tile.label.toLowerCase()}`}
                      accessibilityHint={
                        unavailable
                          ? 'Needs the next app build'
                          : armed
                            ? 'Lands in your Private room'
                            : undefined
                      }
                      style={({ pressed }) => [
                        styles.tile,
                        { backgroundColor: theme.backgroundSelected },
                        pressed && styles.pressed,
                      ]}>
                      {picking === tile.kind ? (
                        <ActivityIndicator color={tile.tint} />
                      ) : (
                        <SymbolView name={tile.icon} size={24} tintColor={tile.tint} />
                      )}
                      <ThemedText style={styles.tileLabel}>{tile.label}</ThemedText>
                      {unavailable ? (
                        <ThemedText type="small" themeColor="textSecondary" style={styles.tileNote}>
                          Next build
                        </ThemedText>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function composerTitle(kind: ComposerKind): string {
  switch (kind) {
    case 'text':
      return 'Add text';
    case 'link':
      return 'Add link';
    case 'color':
      return 'Add colour';
    case 'snippet':
      return 'Add snippet';
  }
}

function Composer({
  kind,
  armed,
  busy,
  onSave,
}: {
  kind: ComposerKind;
  armed: boolean;
  busy: boolean;
  onSave: (raw: string) => void;
}) {
  const theme = useTheme();
  const [value, setValue] = useState(kind === 'color' ? '#0E7C6F' : '');

  const canonicalColor = kind === 'color' ? normalizeHexColor(value) : null;
  const normalizedLink = kind === 'link' ? normalizeManualLink(value) : null;
  const valid =
    kind === 'color'
      ? canonicalColor !== null
      : kind === 'link'
        ? normalizedLink !== null
        : value.trim().length > 0;
  const inlineError =
    value.trim().length === 0
      ? null
      : kind === 'color' && !canonicalColor
        ? 'Use a hex colour like #0E7C6F (or #RGB).'
        : kind === 'link' && !normalizedLink
          ? 'Enter a web link, like example.com or https://example.com/page.'
          : null;

  const scrollRef = useRef<ScrollViewInstance>(null);
  return (
    <ScrollView
      ref={scrollRef}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.composerContent}>
      {kind === 'color' ? (
        <>
          <View style={styles.swatchGrid}>
            {SWATCHES.map((swatch) => {
              const selected = canonicalColor === swatch;
              return (
                <Pressable
                  key={swatch}
                  onPress={() => setValue(swatch)}
                  accessibilityRole="button"
                  accessibilityLabel={`Colour ${swatch}`}
                  accessibilityState={{ selected }}
                  style={[
                    styles.swatch,
                    { backgroundColor: swatch, borderColor: theme.border },
                    selected && { borderColor: theme.text, borderWidth: 3 },
                  ]}
                />
              );
            })}
          </View>
          <View style={styles.colorPreviewRow}>
            <View
              style={[
                styles.colorPreview,
                {
                  backgroundColor: canonicalColor ?? 'transparent',
                  borderColor: theme.border,
                },
              ]}
            />
            <ThemedText type="code" style={styles.colorPreviewText}>
              {canonicalColor ?? '—'}
            </ThemedText>
          </View>
        </>
      ) : null}

      <TextInput
        value={value}
        onChangeText={setValue}
        autoFocus
        multiline={kind === 'text' || kind === 'snippet'}
        autoCapitalize={kind === 'text' || kind === 'snippet' ? 'sentences' : 'none'}
        autoCorrect={kind === 'text' || kind === 'snippet'}
        keyboardType={kind === 'link' ? 'url' : 'default'}
        placeholder={
          kind === 'text'
            ? 'Type or paste text…'
            : kind === 'snippet'
              ? 'Snippet text — {name} placeholders fill in at use time'
              : kind === 'link'
                ? 'example.com or https://…'
                : '#0E7C6F'
        }
        placeholderTextColor={theme.placeholder}
        onFocus={() =>
          // Keep the input (and Save under it) in view once
          // the keyboard lifts the sheet.
          setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 60)
        }
        accessibilityLabel={composerTitle(kind)}
        style={[
          styles.input,
          (kind === 'text' || kind === 'snippet') && styles.inputMultiline,
          {
            backgroundColor: theme.backgroundSelected,
            borderColor: theme.border,
            color: theme.text,
          },
        ]}
      />
      {inlineError ? (
        <ThemedText type="small" style={[styles.error, { color: theme.danger }]}>
          {inlineError}
        </ThemedText>
      ) : kind === 'snippet' ? (
        <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
          {armed
            ? 'A private snippet saves as a plain protected clip — snippets live in the open library.'
            : 'Use {placeholders} for the parts you fill in each time.'}
        </ThemedText>
      ) : null}

      <Pressable
        onPress={() => valid && onSave(kind === 'color' ? (canonicalColor as string) : value)}
        disabled={!valid || busy}
        accessibilityRole="button"
        accessibilityLabel={armed ? 'Save to Private' : 'Save clip'}
        accessibilityState={{ disabled: !valid || busy }}
        style={({ pressed }) => [
          styles.saveButton,
          { backgroundColor: armed ? theme.vault : theme.primary },
          (!valid || busy) && styles.saveDisabled,
          pressed && styles.pressed,
        ]}>
        {busy ? (
          <ActivityIndicator color={armed ? theme.onVault : theme.onPrimary} />
        ) : (
          <ThemedText
            style={[styles.saveLabel, { color: armed ? theme.onVault : theme.onPrimary }]}>
            {armed ? 'Save to Private' : 'Save clip'}
          </ThemedText>
        )}
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 2,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    maxHeight: '88%',
  },
  grabber: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    marginBottom: Spacing.two,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.two,
  },
  headerButton: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, textAlign: 'center' },
  privateBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderRadius: 14,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
    marginBottom: Spacing.three,
  },
  privateBannerText: { fontSize: 13.5, fontWeight: '700', flex: 1 },
  error: { marginBottom: Spacing.two },
  hint: { marginTop: Spacing.two },
  clipboardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderRadius: 18,
    paddingHorizontal: Spacing.three,
    paddingVertical: 14,
    marginBottom: Spacing.three,
  },
  clipboardText: { flex: 1 },
  clipboardTitle: { fontSize: 16, fontWeight: '800' },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
    paddingBottom: Spacing.two,
  },
  tile: {
    width: '23%',
    flexGrow: 1,
    alignItems: 'center',
    gap: 6,
    borderRadius: 18,
    paddingVertical: 16,
    paddingHorizontal: 4,
  },
  tileLabel: { fontSize: 13, fontWeight: '700' },
  tileNote: { fontSize: 10.5, fontWeight: '600' },
  pressed: { opacity: 0.75 },
  composerContent: { paddingBottom: Spacing.two },
  swatchGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
    marginBottom: Spacing.three,
  },
  swatch: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
  },
  colorPreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    marginBottom: Spacing.three,
  },
  colorPreview: { width: 56, height: 40, borderRadius: 12, borderWidth: 1 },
  colorPreviewText: { fontSize: 15 },
  input: {
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: Spacing.three,
    paddingVertical: 12,
    fontSize: 15.5,
  },
  inputMultiline: { minHeight: 110, textAlignVertical: 'top' },
  saveButton: {
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    minHeight: 52,
    marginTop: Spacing.three,
  },
  saveDisabled: { opacity: 0.45 },
  saveLabel: { fontSize: 15.5, fontWeight: '800' },
});
