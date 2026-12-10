import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import {
  AppState,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

/**
 * A vault PIN/passphrase field with a show/hide eye toggle,
 * shared by the VaultGate setup/unlock forms and the
 * Settings change-PIN form so every vault field behaves the
 * same.
 *
 * Masking is done HERE, not by the platform (fix, Dec 10,
 * 2026 — Femi could see his vault PIN on the locked
 * Sensitive/Private pages): the native TextInput's own text
 * is rendered transparent and `secureTextEntry` stays on
 * permanently, so no platform keyboard/inputType quirk
 * (Android number-pad + secure entry, secure-entry toggling
 * leaving stale input flags) can ever paint the digits. The
 * only thing that renders the value is the overlay below:
 * filled dots while hidden, the digits themselves only
 * after an explicit eye tap — and even then it re-hides on
 * blur, on backgrounding, when the value clears, and after
 * a few seconds. Each field owns its visibility state and
 * starts hidden every time it mounts.
 *
 * `style` styles the bordered row (radius, padding, stretch);
 * `inputStyle` carries the text metrics (font size/family).
 * Border and text colours come from the theme here so both
 * Midnight and Lagoon stay correct without caller wiring.
 *
 * PIN mode (Dec 10, 2026, at Femi's request — "at least 4
 * numbers, similar to a pin"): number-pad keyboard, digits
 * only. The non-PIN form remains for entering a legacy
 * text passphrase on vaults created before the PIN switch,
 * so nobody is locked out of their own vault.
 */

export const PIN_MIN_LENGTH = 4;
export const PIN_MAX_LENGTH = 12;

/** How long an eye-revealed PIN stays visible before it
 *  re-hides on its own. */
const REVEAL_TIMEOUT_MS = 5000;

export function isValidPin(value: string): boolean {
  return value.length >= PIN_MIN_LENGTH && /^\d+$/.test(value);
}
export function PassphraseInput({
  value,
  onChangeText,
  placeholder,
  pin = false,
  autoFocus = false,
  returnKeyType,
  onSubmitEditing,
  style,
  inputStyle,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  /** Numeric PIN entry: number pad, digits only. */
  pin?: boolean;
  autoFocus?: boolean;
  returnKeyType?: TextInputProps['returnKeyType'];
  onSubmitEditing?: TextInputProps['onSubmitEditing'];
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
}) {
  const theme = useTheme();
  const [visible, setVisible] = useState(false);

  // Re-hide when the app leaves the foreground: the field may
  // stay mounted (drawer, Settings tab) across backgrounding,
  // and a revealed PIN must not be waiting in plain text on
  // return.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') setVisible(false);
    });
    return () => subscription.remove();
  }, []);

  // A revealed PIN re-hides itself: after a few seconds, and
  // immediately once the value clears (unlock, relock, a
  // failed attempt) so a later entry never starts revealed.
  useEffect(() => {
    if (!visible) return;
    const timer = setTimeout(() => setVisible(false), REVEAL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [visible, value]);

  // An empty field is never "revealed": once the value
  // clears, the next entry starts masked whatever the eye
  // state was.
  const revealed = visible && value.length > 0;

  const flatInputStyle = StyleSheet.flatten(inputStyle) ?? {};
  const overlayText = revealed ? value : '•'.repeat(value.length);

  return (
    <View style={[styles.wrap, style, { borderColor: theme.border }]}>
      <View style={styles.inputWrap}>
        <TextInput
          value={value}
          onChangeText={
            pin
              ? (text) => onChangeText(text.replace(/[^0-9]/g, '').slice(0, PIN_MAX_LENGTH))
              : onChangeText
          }
          keyboardType={pin ? 'number-pad' : 'default'}
          autoFocus={autoFocus}
          placeholder={placeholder}
          placeholderTextColor={theme.textSecondary}
          // Always secure, never toggled: toggling
          // secureTextEntry is exactly what can leave stale
          // native input flags behind on Android. The eye
          // only switches the overlay between dots and
          // digits; the native text is transparent either
          // way, so the digits are never painted by the
          // platform.
          secureTextEntry
          caretHidden
          contextMenuHidden
          autoComplete="off"
          importantForAutofill="no"
          textContentType="none"
          selectionColor="transparent"
          onBlur={() => setVisible(false)}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType={returnKeyType}
          onSubmitEditing={onSubmitEditing}
          accessibilityLabel={placeholder}
          style={[styles.input, inputStyle, styles.transparentText]}
        />
        {value ? (
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.overlay}>
            <Text
              numberOfLines={1}
              style={[
                styles.overlayText,
                {
                  color: theme.text,
                  fontSize: flatInputStyle.fontSize,
                  fontFamily: flatInputStyle.fontFamily,
                  letterSpacing: revealed ? flatInputStyle.letterSpacing : 3,
                },
              ]}>
              {overlayText}
            </Text>
          </View>
        ) : null}
      </View>
      <Pressable
        onPress={() => setVisible(!revealed)}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={
          pin
            ? revealed
              ? 'Hide PIN'
              : 'Show PIN'
            : revealed
              ? 'Hide passphrase'
              : 'Show passphrase'
        }
        accessibilityState={{ selected: revealed }}
        style={({ pressed }) => [styles.eye, pressed && styles.pressed]}>
        <SymbolView
          name={
            revealed
              ? { ios: 'eye.slash', android: 'visibility_off', web: 'visibility_off' }
              : { ios: 'eye', android: 'visibility', web: 'visibility' }
          }
          size={20}
          tintColor={theme.textSecondary}
        />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
  },
  inputWrap: {
    flex: 1,
    justifyContent: 'center',
  },
  input: {
    paddingVertical: 0,
  },
  // The native text must never paint: the overlay is the
  // sole renderer of the value (dots, or digits after an
  // explicit eye tap).
  transparentText: {
    color: 'transparent',
  },
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    justifyContent: 'center',
  },
  overlayText: {
    includeFontPadding: false,
  },
  eye: {
    paddingLeft: Spacing.two,
  },
  pressed: { opacity: 0.6 },
});
