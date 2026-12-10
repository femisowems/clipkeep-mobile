import { Tabs } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { IntegratedBar } from '@/components/integrated-bar';

/**
 * Web twin of app-tabs.tsx — the same capture-integrated
 * bar (Variation C, Dec 10, 2026) on every platform. The
 * implementation is inlined rather than re-exported from
 * './app-tabs': under Metro's platform resolution that
 * specifier can resolve back to this .web file itself.
 */
export default function AppTabs() {
  return (
    <View style={styles.root}>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarStyle: { display: 'none' },
        }}>
        <Tabs.Screen name="index" />
        <Tabs.Screen name="settings" />
      </Tabs>
      <IntegratedBar />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
