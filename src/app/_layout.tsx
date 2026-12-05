import { DarkTheme, DefaultTheme, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useColorScheme } from 'react-native';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import AppTabs from '@/components/app-tabs';
import { SignInScreen } from '@/components/sign-in';
import { SessionProvider, useSession } from '@/lib/session';

SplashScreen.preventAutoHideAsync();

/** The session gate: signed-out shows sign-in, signed-in shows the
 *  app. While the stored session restores, render nothing (the
 *  splash overlay covers it). */
function Gate() {
  const { status } = useSession();
  if (status === 'loading') return null;
  if (status === 'signedOut') return <SignInScreen />;
  return <AppTabs />;
}

export default function TabLayout() {
  const colorScheme = useColorScheme();
  return (
    <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
      <AnimatedSplashOverlay />
      <SessionProvider>
        <Gate />
      </SessionProvider>
    </ThemeProvider>
  );
}
