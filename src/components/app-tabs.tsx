import { Tabs } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { IntegratedBar } from '@/components/integrated-bar';

/**
 * The tab navigator with its own bar hidden — the
 * capture-integrated bar (Variation C, Dec 10, 2026) is
 * the app's bottom chrome instead: Gallery | raised
 * centre capture | Settings, overlaid on both screens.
 * JS tabs (not NativeTabs) because the centre action is
 * custom; everything here is JS, so it ships by OTA.
 * Screens pad their scroll content clear of the bar.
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
