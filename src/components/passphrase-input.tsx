import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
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
 * starts hidden every time the field mounts.
 *
 * `style` styles the bordered row (radius, padding, stretch);
 * `inputStyle` carries the text metrics (font size/family).
 * Border and text colours come from the theme here so both
 * Midnight and Lagoon stay correct without caller wiring.
 */
export function PassphraseInput({
  value,
  onChangeText,
  placeholder,
  returnKeyType,
  onSubmitEditing,
  style,
  inputStyle,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  returnKeyType?: TextInputProps['returnKeyType'];
  onSubmitEditing?: TextInputProps['onSubmitEditing'];
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
}) {
  const theme = useTheme();
  const [visible, setVisible] = useState(false);

  return (
    <View style={[styles.wrap, style, { borderColor: theme.border }]}>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.textSecondary}
        secureTextEntry={!visible}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType={returnKeyType}
        onSubmitEditing={onSubmitEditing}
        style={[styles.input, { color: theme.text }, inputStyle]}
      />
      <Pressable
        onPress={() => setVisible((v) => !v)}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={visible ? 'Hide passphrase' : 'Show passphrase'}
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
