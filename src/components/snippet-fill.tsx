import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { askedPlaceholders, autoValues, resolveSnippet } from '@/lib/snippets';
import type { StoredClip } from '@/lib/types';

/**
 * The snippet fill-in sheet (roadmap #8): one labelled field per
 * ASKED placeholder, the AUTO placeholders ({date}, {time},
 * {clipboard}) already substituted in the live preview below.
 * Confirming copies the finished text — the same "Copied ✓"
 * confirmation the detail view uses. A snippet with no asked
 * placeholders never opens this sheet; the detail copies it
 * resolved, instantly.
 */
export function SnippetFill({
  clip,
  onClose,
}: {
  clip: StoredClip | null;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [values, setValues] = useState<Record<string, string>>({});
  const [clipboardText, setClipboardText] = useState('');
  const [copied, setCopied] = useState(false);

  const clipId = clip?.id;

  // Field state belongs to one clip only — reset when the clip
  // changes (the render-time adjustment pattern, as in the
  // detail view).
  const [fillClipId, setFillClipId] = useState(clipId);
  if (clipId !== fillClipId) {
    setFillClipId(clipId);
    setValues({});
    setCopied(false);
    setClipboardText('');
  }

  // The {clipboard} auto value is whatever is on the clipboard
  // when the sheet opens — read it before Copy replaces it.
  useEffect(() => {
    if (!clipId) return;
    let cancelled = false;
    (async () => {
      try {
        const text = (await Clipboard.hasStringAsync()) ? await Clipboard.getStringAsync() : '';
        if (!cancelled) setClipboardText(text);
      } catch {
        // No readable clipboard text — {clipboard} resolves empty.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clipId]);

  if (!clip || !clip.text) return null;

  const asked = askedPlaceholders(clip.text);
  const finished = resolveSnippet(clip.text, values, autoValues(clipboardText));

  const copy = async () => {
    await Clipboard.setStringAsync(finished);
    setCopied(true);
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <ThemedView style={styles.container}>
        <SafeAreaView style={styles.safeArea}>
          <View style={styles.topBar}>
            <ThemedText type="subtitle">Fill in snippet</ThemedText>
            <Pressable onPress={onClose} hitSlop={12}>
              <ThemedText type="linkPrimary">Done</ThemedText>
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.content}>
            {asked.map((name, index) => (
              <View key={name} style={styles.field}>
                <ThemedText type="smallBold" themeColor="textSecondary">
                  {name.toUpperCase()}
                </ThemedText>
                <TextInput
                  value={values[name] ?? ''}
                  onChangeText={(text) => {
                    setCopied(false);
                    setValues((prev) => ({ ...prev, [name]: text }));
                  }}
                  placeholder={`{${name}}`}
                  placeholderTextColor={theme.textSecondary}
                  style={[styles.input, { color: theme.text }]}
                  autoFocus={index === 0}
                  returnKeyType="done"
                />
              </View>
            ))}

            <View style={styles.field}>
              <ThemedText type="smallBold" themeColor="textSecondary">
                PREVIEW
              </ThemedText>
              <ThemedView type="backgroundElement" style={styles.preview}>
                <ThemedText selectable style={styles.previewText}>
                  {finished}
                </ThemedText>
              </ThemedView>
              <ThemedText type="small" themeColor="textSecondary">
                {'{date}'}, {'{time}'} and {'{clipboard}'} fill themselves — anything still in
                braces is waiting on a field above.
              </ThemedText>
            </View>
          </ScrollView>

          <View style={styles.actions}>
            <Pressable
              onPress={copy}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed]}>
              <ThemedText type="smallBold" style={styles.primaryButtonText}>
                {copied ? 'Copied ✓' : 'Copy finished text'}
              </ThemedText>
            </Pressable>
          </View>
        </SafeAreaView>
      </ThemedView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safeArea: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  content: { padding: Spacing.three, gap: Spacing.three },
  field: { gap: Spacing.one },
  input: {
    borderWidth: 1,
    borderColor: '#88888855',
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
  },
  preview: { borderRadius: 12, padding: Spacing.three },
  previewText: { fontSize: 15, lineHeight: 22 },
  actions: { padding: Spacing.three },
  primaryButton: {
    backgroundColor: BRAND_ACCENT,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
  },
  primaryButtonText: { color: '#FFFFFF' },
  pressed: { opacity: 0.75 },
});
