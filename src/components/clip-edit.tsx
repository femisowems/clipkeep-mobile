import { useState } from 'react';
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BRAND_ACCENT } from '@/components/sign-in';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { StoredClip } from '@/lib/types';

/**
 * The clip text editor (design Variant B): opened from the detail
 * view's top bar, it edits a text/link clip's text in place. The
 * five-button action bar is untouched — Edit lives beside Done.
 * Saving goes through the detail's mutation path, so the record
 * keeps its id, createdAt, pin, board and snippet flag; only the
 * text (and updatedAt) change, and the next push carries it.
 *
 * For a snippet, a chip row above the field inserts the standard
 * placeholders at the cursor — {date}, {time}, {clipboard},
 * {myName} — plus a Custom insert for any other {word} that
 * matches the placeholder grammar, with an optional default
 * ({word:default}) the fill-in falls back to when left blank.
 */

const PLACEHOLDER_WORD_RE = /^[A-Za-z0-9_]+$/;
const CHIP_NAMES = ['date', 'time', 'clipboard', 'myName'] as const;

export function ClipEdit({
  clip,
  onSave,
  onClose,
}: {
  clip: StoredClip | null;
  onSave: (text: string) => Promise<void>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [customOpen, setCustomOpen] = useState(false);
  const [customWord, setCustomWord] = useState('');
  const [customDefault, setCustomDefault] = useState('');
  const [customError, setCustomError] = useState(false);
  const [saving, setSaving] = useState(false);

  const clipId = clip?.id;

  // Draft state belongs to one clip only — reset when the clip
  // changes (the render-time adjustment pattern, as in the
  // detail view and the fill-in sheet).
  const [editClipId, setEditClipId] = useState(clipId);
  if (clipId !== editClipId) {
    setEditClipId(clipId);
    setDraft(clip?.text ?? '');
    setSelection({ start: 0, end: 0 });
    setCustomOpen(false);
    setCustomWord('');
    setCustomDefault('');
    setCustomError(false);
    setSaving(false);
  }

  if (!clip || !clip.text) return null;

  const original = clip.text;
  const dirty = draft !== original;
  const canSave = dirty && draft.trim() !== '' && !saving;

  const insertAtCursor = (token: string) => {
    const start = Math.min(selection.start, draft.length);
    const end = Math.min(selection.end, draft.length);
    const next = draft.slice(0, start) + token + draft.slice(end);
    const cursor = start + token.length;
    setDraft(next);
    setSelection({ start: cursor, end: cursor });
  };

  const insertCustom = () => {
    const word = customWord.trim();
    const def = customDefault.trim();
    // The word follows the placeholder grammar; a default may
    // hold spaces (and further colons) but never braces — the
    // engine's grammar can't read them back.
    if (!PLACEHOLDER_WORD_RE.test(word) || def.includes('{') || def.includes('}')) {
      setCustomError(true);
      return;
    }
    insertAtCursor(def ? `{${word}:${def}}` : `{${word}}`);
    setCustomOpen(false);
    setCustomWord('');
    setCustomDefault('');
    setCustomError(false);
  };

  const requestClose = () => {
    if (!dirty) {
      onClose();
      return;
    }
    Alert.alert('Discard changes?', undefined, [
      { text: 'Keep editing', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: onClose },
    ]);
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    await onSave(draft);
    onClose();
  };

  return (
    <Modal visible animationType="slide" onRequestClose={requestClose}>
      <ThemedView style={styles.container}>
        <SafeAreaView style={styles.safeArea}>
          <View style={styles.topBar}>
            <ThemedText type="subtitle">{clip.isSnippet ? 'Edit snippet' : 'Edit clip'}</ThemedText>
            <View style={styles.topBarActions}>
              <Pressable onPress={requestClose} hitSlop={12}>
                <ThemedText type="linkPrimary">Cancel</ThemedText>
              </Pressable>
              <Pressable onPress={save} hitSlop={12} disabled={!canSave}>
                <ThemedText
                  type="linkPrimary"
                  style={canSave ? styles.saveEnabled : styles.saveDisabled}>
                  Save
                </ThemedText>
              </Pressable>
            </View>
          </View>

          <ScrollView contentContainerStyle={styles.content}>
            {clip.isSnippet ? (
              <View style={styles.field}>
                <ThemedText type="smallBold" themeColor="textSecondary">
                  INSERT PLACEHOLDER
                </ThemedText>
                <View style={styles.chipRow}>
                  {CHIP_NAMES.map((name) => (
                    <Pressable
                      key={name}
                      onPress={() => insertAtCursor(`{${name}}`)}
                      style={({ pressed }) => [styles.chip, pressed && styles.pressed]}>
                      <ThemedText type="smallBold" style={styles.chipLabel}>
                        {`{${name}}`}
                      </ThemedText>
                    </Pressable>
                  ))}
                  <Pressable
                    onPress={() => setCustomOpen((open) => !open)}
                    style={({ pressed }) => [styles.chip, pressed && styles.pressed]}>
                    <ThemedText type="smallBold" style={styles.chipLabel}>
                      Custom…
                    </ThemedText>
                  </Pressable>
                </View>
                {customOpen ? (
                  <View style={styles.customBlock}>
                    <View style={styles.customRow}>
                      <TextInput
                        value={customWord}
                        onChangeText={(text) => {
                          setCustomWord(text);
                          setCustomError(false);
                        }}
                        placeholder="word"
                        placeholderTextColor={theme.textSecondary}
                        style={[styles.customInput, { color: theme.text }]}
                        autoCapitalize="none"
                        autoCorrect={false}
                        returnKeyType="next"
                      />
                      <Pressable
                        onPress={insertCustom}
                        style={({ pressed }) => [styles.insertButton, pressed && styles.pressed]}>
                        <ThemedText type="smallBold" style={styles.primaryButtonText}>
                          Insert
                        </ThemedText>
                      </Pressable>
                    </View>
                    <TextInput
                      value={customDefault}
                      onChangeText={(text) => {
                        setCustomDefault(text);
                        setCustomError(false);
                      }}
                      placeholder="Default if left blank (optional)"
                      placeholderTextColor={theme.textSecondary}
                      style={[styles.customInput, { color: theme.text }]}
                      autoCapitalize="none"
                      autoCorrect={false}
                      returnKeyType="done"
                      onSubmitEditing={insertCustom}
                    />
                    {customError ? (
                      <ThemedText type="small" style={styles.errorText}>
                        Word: letters, digits and underscores only. Default: anything except
                        braces.
                      </ThemedText>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            <View style={styles.field}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
                selection={selection}
                multiline
                autoFocus
                placeholder="Clip text"
                placeholderTextColor={theme.textSecondary}
                style={[styles.input, { color: theme.text }]}
                textAlignVertical="top"
              />
              <ThemedText type="small" themeColor="textSecondary">
                {clip.isSnippet
                  ? 'Anything in {braces} is a placeholder — the amber ones ask at fill-in time, {date}, {time} and {clipboard} fill themselves.'
                  : 'Saving updates the clip on every device at the next sync.'}
              </ThemedText>
            </View>
          </ScrollView>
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
  topBarActions: { flexDirection: 'row', gap: Spacing.four, alignItems: 'center' },
  saveEnabled: { color: BRAND_ACCENT },
  saveDisabled: { opacity: 0.4 },
  content: { padding: Spacing.three, gap: Spacing.three },
  field: { gap: Spacing.one },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  chip: {
    borderRadius: 999,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 7,
    borderWidth: 1,
    borderColor: '#D97706',
  },
  chipLabel: { color: '#D97706' },
  customBlock: { gap: Spacing.one, marginTop: Spacing.one },
  customRow: { flexDirection: 'row', gap: Spacing.two, alignItems: 'center' },
  customInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#88888855',
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
  },
  insertButton: {
    backgroundColor: BRAND_ACCENT,
    borderRadius: 10,
    paddingHorizontal: Spacing.three,
    paddingVertical: 10,
    alignItems: 'center',
  },
  primaryButtonText: { color: '#FFFFFF' },
  errorText: { color: '#C0392B' },
  input: {
    borderWidth: 1,
    borderColor: '#88888855',
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 10,
    fontSize: 15,
    lineHeight: 22,
    minHeight: 180,
  },
  pressed: { opacity: 0.75 },
});
