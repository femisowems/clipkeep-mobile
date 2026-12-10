import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import {
  AppState,
  Pressable,
  StyleSheet,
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
 * A vault passphrase field with a show/hide eye toggle
 * (Dec 10, 2026, at Femi's request — he wants to be able to
 * view the passphrase while typing it). Shared by the
 * VaultGate setup/unlock forms and the Settings
 * change-passphrase form so every passphrase field behaves
 * the same. Each field owns its visibility state; the text
 * starts hidden every time the field mounts, and re-hides
 * on blur and on backgrounding — a revealed passphrase must
 * never sit in plain text on a screen the user has left
 * (Dec 10, 2026: the eye state otherwise survived drawer
 * close/reopen and app backgrounding while the field stayed
 * mounted).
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

export function isValidPin(value: string): boolean {
  return value.length >= PIN_MIN_LENGTH && /^\d+$/.test(value);
}
export function PassphraseInput({
  value,
  onChangeText,
  placeholder,
  pin = false,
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
  returnKeyType?: TextInputProps['returnKeyType'];
  onSubmitEditing?: TextInputProps['onSubmitEditing'];
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
}) {
  const theme = useTheme();
  const [visible, setVisible] = useState(false);

  // Re-hide when the app leaves the foreground: the field may
  // stay mounted (drawer, Settings tab) across backgrounding,
  // and a revealed passphrase must not be waiting in plain
  // text on return.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') setVisible(false);
    });
    return () => subscription.remove();
  }, []);

  return (
    <View style={[styles.wrap, style, { borderColor: theme.border }]}>
      <TextInput
        value={value}
        onChangeText={
          pin
            ? (text) => onChangeText(text.replace(/[^0-9]/g, '').slice(0, PIN_MAX_LENGTH))
            : onChangeText
        }
        keyboardType={pin ? 'number-pad' : 'default'}
        placeholder={placeholder}
        placeholderTextColor={theme.textSecondary}
        secureTextEntry={!visible}
        onBlur={() => setVisible(false)}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType={returnKeyType}
        onSubmitEditing={onSubmitEditing}
        style={[styles.input, { color: theme.text }, inputStyle]}
      />
      <Pressable
        onPress={() => setVisible(!visible)}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={
          pin
            ? visible
              ? 'Hide PIN'
              : 'Show PIN'
            : visible
              ? 'Hide passphrase'
              : 'Show passphrase'
        }
        accessibilityState={{ selected: visible }}
        style={({ pressed }) => [styles.eye, pressed && styles.pressed]}>
        <SymbolView
          name={
            visible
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
  input: {
    flex: 1,
    paddingVertical: 0,
  },
  eye: {
    paddingLeft: Spacing.two,
  },
  pressed: { opacity: 0.6 },
});
