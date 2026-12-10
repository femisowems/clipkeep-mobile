/**
 * Design C design tokens: the Lagoon palette (light) and the
 * Midnight palette (dark), transcribed from the Design C mockup,
 * plus the shared kind/card colour sets and the type scale.
 * The app follows the system appearance — light renders Lagoon,
 * dark renders Midnight (theme decision, Dec 9, 2026).
 */

import '@/global.css';

import { Platform } from 'react-native';

export const Colors = {
  light: {
    text: '#12211D',
    background: '#EEF7F5',
    backgroundElement: '#FFFFFF',
    backgroundSelected: '#EEF3F1',
    textSecondary: '#68766F',
    /** Card / tile / sheet surface (white in Lagoon). */
    surface: '#FFFFFF',
    /** Hairline borders on surfaces. */
    border: '#E2EAE7',
    /** Input placeholder and other faint text. */
    placeholder: '#93A69F',
    /** Brand teal — wordmark "Keep", Settings links. */
    brand: '#387A6F',
    /** Primary action teal — capture button, toggles, primary buttons. */
    primary: '#0E7C6F',
    /** Deep teal — badge text, sync pill text in light. */
    primaryDark: '#0A5F55',
    /** Light-teal emphasis used on dark surfaces; deep teal in light. */
    accentSoft: '#0A5F55',
    /** Text/icons drawn on a filled primary or card colour. */
    onPrimary: '#FFFFFF',
    danger: '#B3372A',
    /** Snippet accent (amber) — snippet card, toggle, fill-in. */
    snippet: '#D97706',
    /** Vault mustard — the armed private-save state. Deliberately a
     *  different hue from the idle primary teal, not a darker shade
     *  of it: teal → darker teal read as "no change" (Femi, Dec 10). */
    vault: '#E9A13B',
    /** Glyphs drawn on the vault mustard. */
    onVault: '#12211D',
    badgeBg: '#E2F3EF',
    badgeText: '#0A5F55',
    boardTagText: '#47635B',
    toggleOn: '#0E7C6F',
    toggleOff: '#CFDCD8',
    pillBg: '#FFFFFF',
    pillBorder: '#CFE3DE',
    pillText: '#0A5F55',
    pillDot: '#0E7C6F',
    /** Fresh-clip flash: the tint a just-captured tile flashes
     *  from before settling back to the surface colour. */
    flashTint: '#D9F2EC',
  },
  dark: {
    text: '#EDF2F7',
    background: '#14161C',
    backgroundElement: '#1E232E',
    backgroundSelected: '#2B313E',
    textSecondary: '#9AA3B2',
    surface: '#1E232E',
    border: '#2B313E',
    placeholder: '#7C8698',
    brand: '#387A6F',
    primary: '#0E7C6F',
    primaryDark: '#0A5F55',
    accentSoft: '#7DD3C8',
    onPrimary: '#FFFFFF',
    danger: '#B3372A',
    snippet: '#D97706',
    vault: '#E9A13B',
    onVault: '#12211D',
    badgeBg: '#123F3A',
    badgeText: '#7DD3C8',
    boardTagText: '#CBD5E1',
    toggleOn: '#0E7C6F',
    toggleOff: '#3A4152',
    pillBg: '#1E232E',
    pillBorder: '#2B313E',
    pillText: '#7DD3C8',
    pillDot: '#7DD3C8',
    flashTint: '#134E4A',
  },
} as const;

export type ThemeColor = keyof typeof Colors.light & keyof typeof Colors.dark;

/** Clip-kind colours (dots, labels) — the same in both palettes. */
export const KindColors = {
  text: '#E8912D',
  link: '#0F766E',
  image: '#8B5CF6',
  color: '#B9CDC9',
  file: '#64748B',
  video: '#E0526E',
  /** Phone-only shared documents — the Mac's file blue. */
  document: '#2563EB',
} as const;

/** Summary-card colours — the same in both palettes. Orange is
 *  reserved for the All-clips card; primary teal is Pinned. */
export const CardColors = {
  all: '#E4572E',
  pinned: '#0E7C6F',
  boards: '#5B5BD6',
  snippets: '#D97706',
} as const;

/** Board cover colours, hashed from the board name. */
export const BoardCoverColors = [
  '#E4572E',
  '#0E7C6F',
  '#5B5BD6',
  '#E8912D',
  '#8B5CF6',
  '#0F766E',
] as const;

/** Ring drawn on the active summary card (app-only affordance). */
export const CardActiveRing = '#12211D55';

/**
 * Design C typefaces: Manrope for UI text, Poppins for the
 * wordmark, JetBrains Mono for codes and hex values. The families
 * are loaded at runtime in the root layout (expo-font); each
 * weight is its own family name, as @expo-google-fonts ships them.
 */
export const FontFamilies = {
  sans: {
    400: 'Manrope_400Regular',
    500: 'Manrope_500Medium',
    600: 'Manrope_600SemiBold',
    700: 'Manrope_700Bold',
    800: 'Manrope_800ExtraBold',
  },
  wordmark: 'Poppins_700Bold',
  mono: {
    400: 'JetBrainsMono_400Regular',
    700: 'JetBrainsMono_700Bold',
  },
} as const;

export const Fonts = Platform.select({
  ios: {
    sans: FontFamilies.sans[500],
    serif: 'ui-serif',
    rounded: FontFamilies.sans[500],
    mono: FontFamilies.mono[400],
  },
  default: {
    sans: FontFamilies.sans[500],
    serif: 'serif',
    rounded: FontFamilies.sans[500],
    mono: FontFamilies.mono[400],
  },
  web: {
    sans: 'var(--font-display)',
    serif: 'var(--font-serif)',
    rounded: 'var(--font-rounded)',
    mono: 'var(--font-mono)',
  },
});

/** Design C type scale (sizes/weights from the mockup). */
export const TypeScale = {
  screenTitle: { fontSize: 20, lineHeight: 24, fontWeight: '800' },
  sectionLabel: { fontSize: 12, fontWeight: '800', letterSpacing: 0.6 },
  tileKind: { fontSize: 10.5, fontWeight: '800', letterSpacing: 0.5 },
  tilePreview: { fontSize: 13.5, fontWeight: '600', lineHeight: 19 },
  tileFooter: { fontSize: 11, fontWeight: '600' },
  body: { fontSize: 14.5, lineHeight: 21, fontWeight: '500' },
  bodyLarge: { fontSize: 16.5, fontWeight: '600', lineHeight: 26 },
  button: { fontSize: 15, fontWeight: '800' },
  rowTitle: { fontSize: 14.5, fontWeight: '700' },
  rowSub: { fontSize: 12, fontWeight: '600' },
} as const;

export const Spacing = {
  half: 2,
  one: 4,
  two: 8,
  three: 16,
  four: 24,
  five: 32,
  six: 64,
} as const;

export const BottomTabInset = Platform.select({ ios: 50, android: 80 }) ?? 0;
export const MaxContentWidth = 800;
