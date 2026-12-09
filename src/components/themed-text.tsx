import { Platform, StyleSheet, Text, type TextProps, type TextStyle } from 'react-native';

import { FontFamilies, Fonts, ThemeColor, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export type ThemedTextProps = TextProps & {
  type?: 'default' | 'title' | 'small' | 'smallBold' | 'subtitle' | 'link' | 'linkPrimary' | 'code';
  themeColor?: ThemeColor;
};

function weightOf(value: TextStyle['fontWeight']): number {
  if (value === 'bold') return 700;
  if (value === 'normal' || value == null) return 500;
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) ? n : 500;
}

function sansFamily(weight: number): string {
  if (weight >= 800) return FontFamilies.sans[800];
  if (weight >= 700) return FontFamilies.sans[700];
  if (weight >= 600) return FontFamilies.sans[600];
  if (weight >= 500) return FontFamilies.sans[500];
  return FontFamilies.sans[400];
}

export function ThemedText({ style, type = 'default', themeColor, ...rest }: ThemedTextProps) {
  const theme = useTheme();

  // Design C typefaces ship as one family per weight, so the
  // family follows the effective fontWeight of the merged style
  // (native only — web keeps its CSS font variables). An explicit
  // fontFamily in the caller's style always wins.
  const flat = StyleSheet.flatten([styles[type], style]) as TextStyle | undefined;
  const weight = weightOf(flat?.fontWeight);
  let fontFamily: string | undefined;
  if (type === 'code') {
    fontFamily =
      Platform.OS === 'web'
        ? Fonts.mono
        : weight >= 700
          ? FontFamilies.mono[700]
          : FontFamilies.mono[400];
  } else if (Platform.OS !== 'web') {
    if (flat?.fontFamily) {
      fontFamily = flat.fontFamily;
    } else if (type === 'title') {
      fontFamily = FontFamilies.wordmark;
    } else {
      fontFamily = sansFamily(weight);
    }
  }

  return (
    <Text
      style={[
        { color: theme[themeColor ?? 'text'] },
        styles[type],
        fontFamily ? { fontFamily } : null,
        type === 'linkPrimary' ? { color: theme.primary } : null,
        style,
      ]}
      {...rest}
    />
  );
}

const styles = StyleSheet.create({
  small: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: 500,
  },
  smallBold: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: 700,
  },
  default: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: 500,
  },
  title: {
    ...TypeScale.screenTitle,
  },
  subtitle: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: 800,
  },
  link: {
    lineHeight: 30,
    fontSize: 14,
  },
  linkPrimary: {
    lineHeight: 30,
    fontSize: 14,
  },
  code: {
    fontWeight: Platform.select({ android: 700 }) ?? 500,
    fontSize: 12,
  },
});
