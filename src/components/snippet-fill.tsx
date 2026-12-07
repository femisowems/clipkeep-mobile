import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { getSnippetAnswers, getSnippetName, saveSnippetAnswers } from '@/lib/db';
import { askedPlaceholders, autoValues, resolveSnippetSegments } from '@/lib/snippets';
import type { StoredClip } from '@/lib/types';

/**
 * The snippet fill-in sheet (roadmap #8): one labelled field per
 * ASKED placeholder, the AUTO placeholders ({date}, {time},
 * {clipboard} — and {myName} once a name is set in Settings)
 * already substituted in the live preview below. A field opens
 * prefilled with the answer last used for this snippet, else
 * the placeholder's {name:default}, else blank; a placeholder
 * with neither stays literal in the output and shows amber in
 * the preview. Confirming copies the finished text — the same
 * "Copied ✓" confirmation the detail view uses — and remembers
 * the answers used, on this phone only. A snippet with no asked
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
  const [myName, setMyName] = useState('');
  const [copied, setCopied] = useState(false);

  const clipId = clip?.id;
  const clipText = clip?.text;

  // Field state belongs to one clip only — reset when the clip
  // changes (the render-time adjustment pattern, as in the
  // detail view).
  const [fillClipId, setFillClipId] = useState(clipId);
  if (clipId !== fillClipId) {
    setFillClipId(clipId);
    setValues({});
    setCopied(false);
    setClipboardText('');
    setMyName('');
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

  // The profile name (Settings) decides whether {myName} asks
  // or fills itself, and the remembered answers prefill the
  // fields — remembered first, then the placeholder's default.
  useEffect(() => {
    if (!clipId || !clipText) return;
    let cancelled = false;
    (async () => {
      try {
        const [answers, name] = await Promise.all([getSnippetAnswers(clipId), getSnippetName()]);
        if (cancelled) return;
        setMyName(name);
        const initial: Record<string, string> = {};
        for (const p of askedPlaceholders(clipText, name || undefined)) {
          const remembered = answers[p.name];
          if (remembered) initial[p.name] = remembered;
          else if (p.def !== undefined) initial[p.name] = p.def;
        }
        setValues(initial);
      } catch {
        // No stored memory — fields open blank, defaults aside.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clipId, clipText]);

  if (!clip || !clip.text) return null;

  const asked = askedPlaceholders(clip.text, myName || undefined);
  const autos = autoValues(clipboardText, new Date(), myName || undefined);
  const segments = resolveSnippetSegments(clip.text, values, autos);
  const finished = segments.map((s) => s.text).join('');

  const copy = async () => {
    await Clipboard.setStringAsync(finished);
    // Remember the answers this copy used — the non-empty field
    // values — so the next fill-in opens with them in place.
    try {
      const used: Record<string, string> = {};
      for (const p of asked) {
        const v = values[p.name];
        if (v !== undefined && v !== '') used[p.name] = v;
      }
      await saveSnippetAnswers(clip.id, used);
    } catch {
      // Memory is best-effort; the copy already happened.
    }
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
            {asked.map((p, index) => (
              <View key={p.name} style={styles.field}>
                <ThemedText type="smallBold" themeColor="textSecondary">
                  {p.name.toUpperCase()}
                </ThemedText>
                <TextInput
                  value={values[p.name] ?? ''}
                  onChangeText={(text) => {
                    setCopied(false);
                    setValues((prev) => ({ ...prev, [p.name]: text }));
                  }}
                  placeholder={p.def ?? `{${p.name}}`}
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
                  {segments.map((segment, i) =>
                    segment.literal ? (
                      <Text key={i} style={styles.literalText}>
                        {segment.text}
                      </Text>
                    ) : (
                      segment.text
                    ),
                  )}
                </ThemedText>
              </ThemedView>
              <ThemedText type="small" themeColor="textSecondary">
                {'{date}'}, {'{time}'} and {'{clipboard}'} fill themselves — anything in amber is
                still waiting on a field above.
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
  literalText: { color: '#D97706', fontWeight: '700' },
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
