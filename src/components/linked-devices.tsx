import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { LinkQr } from '@/components/link-qr';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Fonts, Spacing, TypeScale } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { linkEngine } from '@/lib/link/engine';
import { codeLinkUrl, LINK_DEFAULT_PORT } from '@/lib/link/protocol';

/**
 * Settings → Linked Devices (device linking v1, Dec 16,
 * 2026). Phone-first flow from the approved mockup: code
 * first, QR as the shortcut; the whole library syncs,
 * Protected rooms sealed; sync runs while the app is open.
 *
 * The copy is the honest spec copy, verbatim where the
 * protocol fixes it: no account, stays on your Wi-Fi,
 * nothing stored in ClipKeep's cloud, no backup, device
 * name visible on the Wi-Fi, unpairing stops future sync
 * only. The confirm-words step itself is a modal from the
 * link provider, so it surfaces wherever the user is when
 * the other device connects.
 */
export function LinkedDevicesSection() {
  const theme = useTheme();
  const snapshot = useSyncExternalStore(linkEngine.subscribe, linkEngine.getSnapshot);
  const [flow, setFlow] = useState<'none' | 'show' | 'enter'>('none');
  const [codeInput, setCodeInput] = useState('');
  const [manualHost, setManualHost] = useState('');
  const [manualPort, setManualPort] = useState(String(LINK_DEFAULT_PORT));
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    void linkEngine.ensureDiscovery();
  }, []);

  const pairing = snapshot.pairing;
  useEffect(() => {
    if (!pairing?.expiresAt || pairing.phase !== 'showingCode') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pairing?.expiresAt, pairing?.phase]);

  const confirmUnpair = (deviceId: string, name: string) => {
    Alert.alert(
      `Unpair ${name}?`,
      'Unpairing stops future sync. Clips already on the other device stay there.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unpair',
          style: 'destructive',
          onPress: () => void linkEngine.unpair(deviceId),
        },
      ],
    );
  };

  const secondsLeft =
    pairing?.expiresAt && pairing.phase === 'showingCode'
      ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000))
      : null;

  return (
    <View style={styles.group}>
      <ThemedText style={[styles.groupLabel, { color: theme.textSecondary }]}>
        LINKED DEVICES
      </ThemedText>
      <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
        <ThemedText style={styles.rowTitle}>Link a device — no account, stays on your Wi-Fi.</ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          Both devices must be on the same Wi-Fi. Clips go directly between them —
          nothing is stored in ClipKeep’s cloud, and there’s no backup. Cloud sync
          stays available separately.
        </ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          Your whole library syncs, including Protected rooms — those travel sealed
          and only open after you unlock them here. Sync runs while ClipKeep is open
          on both devices. Other people on this Wi-Fi can see this device’s name
          {snapshot.deviceName ? ` (“${snapshot.deviceName}”)` : ''} while it is
          linked or showing a code.
        </ThemedText>

        {!snapshot.available ? (
          <ThemedText type="small" themeColor="textSecondary">
            Device linking needs the new ClipKeep build — this installed build does
            not include it yet. Install the latest build and this section comes alive;
            your clips and sign-in carry over.
          </ThemedText>
        ) : (
          <>
            {snapshot.peers.map((peer) => {
              const session = snapshot.sessions.find((s) => s.deviceId === peer.deviceId);
              const discovered = snapshot.discovered.some((d) => d.deviceId === peer.deviceId);
              return (
                <View key={peer.deviceId} style={styles.peerBlock}>
                  <View style={[styles.divider, { backgroundColor: theme.border }]} />
                  <View style={styles.cardRow}>
                    <View style={styles.cardText}>
                      <ThemedText style={styles.rowTitle}>{peer.name}</ThemedText>
                      <ThemedText type="small" themeColor="textSecondary">
                        {peer.plat === 'mac' ? 'Mac' : peer.plat} ·{' '}
                        {session
                          ? session.status === 'synced'
                            ? `Synced${session.detail ? ` — ${session.detail}` : ''}`
                            : session.status === 'syncing'
                              ? 'Syncing…'
                              : session.status === 'error'
                                ? (session.detail ?? 'Connection closed')
                                : 'Connecting…'
                          : discovered
                            ? 'On this Wi-Fi'
                            : 'Not seen on this Wi-Fi'}
                        {peer.lastSync
                          ? ` · last synced ${formatWhen(peer.lastSync)}`
                          : ' · not synced yet'}
                      </ThemedText>
                    </View>
                    {session?.status === 'syncing' || session?.status === 'connecting' ? (
                      <ActivityIndicator color={theme.primary} />
                    ) : null}
                  </View>
                  <View style={styles.actionRow}>
                    <Pressable
                      onPress={() => void linkEngine.syncPeer(peer.deviceId)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={`Sync now with ${peer.name}`}>
                      <ThemedText type="linkPrimary">Sync now</ThemedText>
                    </Pressable>
                    <Pressable
                      onPress={() => confirmUnpair(peer.deviceId, peer.name)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={`Unpair ${peer.name}`}>
                      <ThemedText type="small" style={{ color: theme.danger }}>
                        Unpair
                      </ThemedText>
                    </Pressable>
                  </View>
                </View>
              );
            })}

            <View style={[styles.divider, { backgroundColor: theme.border }]} />

            {pairing && pairing.phase === 'paired' ? (
              <View style={styles.flowBlock}>
                <ThemedText style={styles.rowTitle}>
                  Linked{pairing.peerName ? ` with ${pairing.peerName}` : ''} ✓
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  Your libraries are syncing over this Wi-Fi. They will sync again
                  whenever both apps are open on the same Wi-Fi — no code needed.
                </ThemedText>
                <Pressable onPress={() => { linkEngine.dismissPairing(); setFlow('none'); }} hitSlop={8}>
                  <ThemedText type="linkPrimary">Done</ThemedText>
                </Pressable>
              </View>
            ) : flow === 'show' || (pairing && pairing.mode === 'show') ? (
              <View style={styles.flowBlock}>
                {pairing?.code && pairing.phase !== 'failed' ? (
                  <>
                    <ThemedText type="small" themeColor="textSecondary">
                      On the other device, choose “Enter a code” and type this — or scan
                      the QR. The code works once
                      {secondsLeft !== null
                        ? ` and expires in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`
                        : ''}
                      .
                    </ThemedText>
                    <ThemedText
                      style={[styles.code, { color: theme.text }]}
                      accessibilityLabel={`Pairing code ${pairing.code.split('').join(' ')}`}>
                      {pairing.code}
                    </ThemedText>
                    {snapshot.deviceId ? (
                      <LinkQr value={codeLinkUrl(pairing.code, snapshot.deviceId)} />
                    ) : null}
                    <ThemedText type="small" themeColor="textSecondary">
                      {pairing.phase === 'confirmWords'
                        ? 'Check the words on both screens and confirm on both devices.'
                        : pairing.phase === 'awaitingProof'
                          ? `Connecting to ${pairing.peerName ?? 'the other device'}…`
                          : snapshot.advertised
                            ? 'Waiting for the other device on this Wi-Fi…'
                            : `This phone is listening${snapshot.localAddress ? ` at ${snapshot.localAddress}` : ''}${snapshot.listenPort ? `:${snapshot.listenPort}` : ''} — enter that address on the other device if it cannot find this phone.`}
                    </ThemedText>
                  </>
                ) : (
                  <ThemedText type="small" themeColor="textSecondary">
                    {pairing?.failure === 'expired'
                      ? 'That code expired.'
                      : pairing?.failure === 'burned'
                        ? 'That code was burned after too many wrong attempts.'
                        : 'That pairing did not finish.'}{' '}
                    Show a fresh code to try again.
                  </ThemedText>
                )}
                <View style={styles.actionRow}>
                  <Pressable
                    onPress={() => void linkEngine.showCode()}
                    hitSlop={8}
                    accessibilityRole="button">
                    <ThemedText type="linkPrimary">Show a fresh code</ThemedText>
                  </Pressable>
                  <Pressable
                    onPress={() => { linkEngine.cancelPairing(); setFlow('none'); }}
                    hitSlop={8}
                    accessibilityRole="button">
                    <ThemedText type="small" themeColor="textSecondary">
                      Cancel
                    </ThemedText>
                  </Pressable>
                </View>
              </View>
            ) : flow === 'enter' || (pairing && pairing.mode === 'enter') ? (
              <View style={styles.flowBlock}>
                <ThemedText type="small" themeColor="textSecondary">
                  Show a code on the other device, then type it here. Scanning a QR
                  with the camera app also works — it opens ClipKeep with the code
                  filled in.
                </ThemedText>
                {snapshot.discovered.filter(
                  (d) => !snapshot.peers.some((p) => p.deviceId === d.deviceId),
                ).length > 0 ? (
                  <View style={styles.flowBlock}>
                    <ThemedText type="smallBold">Found on this Wi-Fi</ThemedText>
                    {snapshot.discovered
                      .filter((d) => !snapshot.peers.some((p) => p.deviceId === d.deviceId))
                      .map((device) => {
                        const selected = selectedDeviceId === device.deviceId;
                        return (
                          <Pressable
                            key={device.serviceName}
                            onPress={() => setSelectedDeviceId(device.deviceId)}
                            accessibilityRole="radio"
                            accessibilityState={{ selected }}
                            style={[
                              styles.deviceRow,
                              { borderColor: selected ? theme.primary : theme.border },
                            ]}>
                            <View style={styles.cardText}>
                              <ThemedText type="smallBold">{device.name}</ThemedText>
                              <ThemedText type="small" themeColor="textSecondary">
                                {device.plat === 'mac' ? 'Mac' : device.plat} · {device.host}
                              </ThemedText>
                            </View>
                            {selected ? (
                              <ThemedText type="subtitle" style={{ color: theme.primary }}>
                                ✓
                              </ThemedText>
                            ) : null}
                          </Pressable>
                        );
                      })}
                  </View>
                ) : (
                  <ThemedText type="small" themeColor="textSecondary">
                    Looking for ClipKeep devices on this Wi-Fi… open ClipKeep on the
                    other device and show a code there.
                  </ThemedText>
                )}
                <TextInput
                  value={codeInput}
                  onChangeText={(text) => setCodeInput(text.toUpperCase())}
                  placeholder="XXXX-XXXX"
                  placeholderTextColor={theme.textSecondary}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  maxLength={9}
                  accessibilityLabel="Pairing code"
                  style={[
                    styles.codeInput,
                    {
                      color: theme.text,
                      borderColor: theme.border,
                      backgroundColor: theme.background,
                    },
                  ]}
                />
                <View style={styles.actionRow}>
                  <Pressable
                    onPress={() => {
                      const target = snapshot.discovered.find(
                        (d) => d.deviceId === selectedDeviceId,
                      );
                      void linkEngine.enterCode(codeInput, target);
                    }}
                    hitSlop={8}
                    accessibilityRole="button">
                    <ThemedText type="linkPrimary">Link</ThemedText>
                  </Pressable>
                  <Pressable
                    onPress={() => { linkEngine.cancelPairing(); setFlow('none'); }}
                    hitSlop={8}
                    accessibilityRole="button">
                    <ThemedText type="small" themeColor="textSecondary">
                      Cancel
                    </ThemedText>
                  </Pressable>
                </View>
                {pairing?.phase === 'confirmWords' ? (
                  <ThemedText type="small" themeColor="textSecondary">
                    Check the words on both screens and confirm on both devices.
                  </ThemedText>
                ) : pairing?.phase === 'connecting' || pairing?.phase === 'awaitingProof' ? (
                  <View style={styles.cardRow}>
                    <ActivityIndicator color={theme.primary} />
                    <ThemedText type="small" themeColor="textSecondary">
                      Connecting…
                    </ThemedText>
                  </View>
                ) : null}
                <View style={[styles.divider, { backgroundColor: theme.border }]} />
                <ThemedText type="small" themeColor="textSecondary">
                  Can’t find it? Guest Wi-Fi and VPNs can hide devices. Enter the other
                  device’s address manually (it is shown under its code; the usual
                  port is {LINK_DEFAULT_PORT}):
                </ThemedText>
                <View style={styles.manualRow}>
                  <TextInput
                    value={manualHost}
                    onChangeText={setManualHost}
                    placeholder="192.168.1.20"
                    placeholderTextColor={theme.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="numbers-and-punctuation"
                    accessibilityLabel="Other device address"
                    style={[
                      styles.manualInput,
                      {
                        color: theme.text,
                        borderColor: theme.border,
                        backgroundColor: theme.background,
                      },
                    ]}
                  />
                  <TextInput
                    value={manualPort}
                    onChangeText={setManualPort}
                    placeholder={String(LINK_DEFAULT_PORT)}
                    placeholderTextColor={theme.textSecondary}
                    keyboardType="number-pad"
                    accessibilityLabel="Other device port"
                    style={[
                      styles.portInput,
                      {
                        color: theme.text,
                        borderColor: theme.border,
                        backgroundColor: theme.background,
                      },
                    ]}
                  />
                  <Pressable
                    onPress={() => {
                      const port = Number.parseInt(manualPort, 10);
                      if (manualHost.trim() && Number.isFinite(port)) {
                        void linkEngine.enterCode(codeInput, undefined, {
                          host: manualHost.trim(),
                          port,
                        });
                      }
                    }}
                    hitSlop={8}
                    accessibilityRole="button">
                    <ThemedText type="linkPrimary">Link by address</ThemedText>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={styles.actionRow}>
                <Pressable
                  onPress={() => {
                    setFlow('show');
                    void linkEngine.showCode();
                  }}
                  hitSlop={8}
                  accessibilityRole="button">
                  <ThemedText type="linkPrimary">Show a code</ThemedText>
                </Pressable>
                <Pressable
                  onPress={() => setFlow('enter')}
                  hitSlop={8}
                  accessibilityRole="button">
                  <ThemedText type="linkPrimary">Enter a code</ThemedText>
                </Pressable>
              </View>
            )}

            {snapshot.note ? (
              <ThemedText type="small" style={styles.noteText}>
                {snapshot.note}
              </ThemedText>
            ) : null}
          </>
        )}
      </ThemedView>
    </View>
  );
}

function formatWhen(epochMs: number): string {
  const date = new Date(epochMs);
  const today = new Date();
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay
    ? `today ${time}`
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${time}`;
}

const styles = StyleSheet.create({
  group: { gap: Spacing.two },
  groupLabel: { ...TypeScale.sectionLabel, textTransform: 'uppercase' },
  card: {
    borderWidth: 1,
    borderRadius: 16,
    padding: Spacing.three,
    gap: Spacing.two + 2,
  },
  cardText: { flex: 1 },
  rowTitle: { ...TypeScale.rowTitle },
  cardRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  divider: { height: 1 },
  peerBlock: { gap: Spacing.two + 2 },
  flowBlock: { gap: Spacing.two + 2 },
  actionRow: { flexDirection: 'row', gap: Spacing.four, alignItems: 'center' },
  code: {
    fontFamily: Fonts.mono,
    fontSize: 34,
    fontWeight: '700',
    letterSpacing: 3,
    textAlign: 'center',
  },
  codeInput: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 10,
    fontSize: 20,
    fontFamily: Fonts.mono,
    letterSpacing: 2,
    textAlign: 'center',
  },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 10,
  },
  manualRow: { flexDirection: 'row', gap: Spacing.two, alignItems: 'center' },
  manualInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
    fontFamily: Fonts.sans,
  },
  portInput: {
    width: 84,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 9,
    fontSize: 14,
    fontFamily: Fonts.sans,
  },
  noteText: { lineHeight: 19 },
});
