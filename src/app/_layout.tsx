import {
  JetBrainsMono_400Regular,
  JetBrainsMono_700Bold,
} from '@expo-google-fonts/jetbrains-mono';
import {
  Manrope_400Regular,
  Manrope_500Medium,
  Manrope_600SemiBold,
  Manrope_700Bold,
  Manrope_800ExtraBold,
} from '@expo-google-fonts/manrope';
import { Poppins_700Bold } from '@expo-google-fonts/poppins';
import { useFonts } from 'expo-font';
import { DarkTheme, DefaultTheme, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useColorScheme } from 'react-native';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import AppTabs from '@/components/app-tabs';
import { SignInScreen } from '@/components/sign-in';
import { LinkProvider } from '@/components/link-provider';
import { CaptureProvider } from '@/lib/capture-context';
import { SessionProvider, useSession } from '@/lib/session';
import { VaultProvider } from '@/lib/vault';

SplashScreen.preventAutoHideAsync();

/** The session gate: signed-out shows sign-in, signed-in shows the
 *  app. While the stored session restores, render nothing (the
 *  splash overlay covers it). */
function Gate() {
  const { status } = useSession();
  if (status === 'loading') return null;
  if (status === 'signedOut') return <SignInScreen />;
  return (
    <CaptureProvider>
      <LinkProvider>
        <AppTabs />
      </LinkProvider>
    </CaptureProvider>
  );
}

export default function TabLayout() {
  const colorScheme = useColorScheme();
  // Design C typefaces (Manrope / Poppins / JetBrains Mono),
  // loaded at runtime so they ship over OTA. Rendering is not
  // gated on them — text falls back to the system font for the
  // brief moment before they land.
  useFonts({
    Manrope_400Regular,
    Manrope_500Medium,
    Manrope_600SemiBold,
    Manrope_700Bold,
    Manrope_800ExtraBold,
    Poppins_700Bold,
    JetBrainsMono_400Regular,
    JetBrainsMono_700Bold,
  });
  return (
    <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
      <AnimatedSplashOverlay />
      <SessionProvider>
        <VaultProvider>
          <Gate />
        </VaultProvider>
      </SessionProvider>
    </ThemeProvider>
  );
}
