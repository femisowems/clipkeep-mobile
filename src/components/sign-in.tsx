import { useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { FontFamilies, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { AuthError } from '@/lib/cognito';
import { useSession } from '@/lib/session';

export const BRAND_ACCENT = '#E4572E';

/**
 * Email-code sign-in: the same passwordless flow as the Mac app.
 * Enter an email, Cognito sends a one-time code, the code signs in.
 * A fresh address creates its account when the code completes, so
 * there is no separate sign-up.
 */
export function SignInScreen() {
  const theme = useTheme();
  const { beginEmailOtp, completeEmailOtp, cancelEmailOtp, signInWithGoogle } = useSession();

  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showError = (err: unknown) => {
    setError(err instanceof AuthError ? err.message : 'Something went wrong. Try again.');
  };

  const google = async () => {
    setGoogleBusy(true);
    setError(null);
    try {
      await signInWithGoogle();
      // The session gate swaps this screen for the app on success.
    } catch (err) {
      // Backing out of the Google sheet is not an error.
      if (!(err instanceof AuthError && err.code === 'Cancelled')) {
        showError(err);
      }
    } finally {
      setGoogleBusy(false);
    }
  };

  const sendCode = async () => {
    setBusy(true);
    setError(null);
    try {
      await beginEmailOtp(email);
      setCode('');
      setStep('code');
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setBusy(true);
    setError(null);
    try {
      await completeEmailOtp(code);
      // The session gate swaps this screen for the app on success.
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const restart = () => {
    cancelEmailOtp();
    setStep('email');
    setCode('');
    setError(null);
  };

  return (
    <ThemedView style={styles.container}>
      <SafeAreaView style={styles.safeArea}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.content}>
          <View style={styles.header}>
            <Image source={require('@/assets/images/icon.png')} style={styles.logo} />
            <View style={styles.wordmarkRow}>
              <ThemedText style={styles.wordmark}>Clip</ThemedText>
              <ThemedText style={[styles.wordmark, { color: theme.brand }]}>Keep</ThemedText>
            </View>
            <ThemedText type="small" themeColor="textSecondary" style={styles.subtitle}>
              {step === 'email'
                ? 'Sign in with your email — we send you a code. Same account as ClipKeep on your Mac.'
                : `Enter the code sent to ${email.trim().toLowerCase()}.`}
            </ThemedText>
          </View>

          <ThemedView type="surface" style={[styles.card, { borderColor: theme.border }]}>
            <ThemedText style={[styles.fieldLabel, { color: theme.textSecondary }]}>
              {step === 'email' ? 'EMAIL' : 'CODE'}
            </ThemedText>
            {step === 'email' ? (
              <TextInput
                value={email}
                onChangeText={setEmail}
                placeholder="you@example.com"
                placeholderTextColor={theme.placeholder}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                editable={!busy}
                onSubmitEditing={sendCode}
                style={[
                  styles.input,
                  {
                    color: theme.text,
                    backgroundColor: theme.background,
                    borderColor: theme.border,
                  },
                ]}
              />
            ) : (
              <TextInput
                value={code}
                onChangeText={setCode}
                placeholder="One-time code"
                placeholderTextColor={theme.placeholder}
                keyboardType="number-pad"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="one-time-code"
                editable={!busy}
                onSubmitEditing={verify}
                style={[
                  styles.input,
                  {
                    color: theme.text,
                    backgroundColor: theme.background,
                    borderColor: theme.border,
                  },
                ]}
              />
            )}
          </ThemedView>

          {error ? (
            <ThemedText type="small" style={{ color: theme.danger }}>
              {error}
            </ThemedText>
          ) : null}

          <Pressable
            onPress={step === 'email' ? sendCode : verify}
            disabled={busy || (step === 'email' ? !email.trim() : !code.trim())}
            style={({ pressed }) => [
              styles.primaryButton,
              { backgroundColor: theme.primary },
              (pressed || busy) && styles.pressed,
              (step === 'email' ? !email.trim() : !code.trim()) && styles.disabled,
            ]}>
            {busy ? (
              <ActivityIndicator color={theme.onPrimary} />
            ) : (
              <ThemedText type="smallBold" style={{ color: theme.onPrimary }}>
                {step === 'email' ? 'Email me a code' : 'Sign in'}
              </ThemedText>
            )}
          </Pressable>

          <ThemedText type="small" themeColor="textSecondary" style={styles.syncLine}>
            One account syncs Mac, iOS, Android & Web
          </ThemedText>

          {step === 'code' ? (
            <View style={styles.linkRow}>
              <Pressable onPress={sendCode} disabled={busy}>
                <ThemedText type="linkPrimary">Send a new code</ThemedText>
              </Pressable>
              <Pressable onPress={restart} disabled={busy}>
                <ThemedText type="linkPrimary">Use a different email</ThemedText>
              </Pressable>
            </View>
          ) : (
            <>
              <View style={styles.dividerRow}>
                <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                <ThemedText type="small" themeColor="textSecondary">
                  or
                </ThemedText>
                <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
              </View>
              <Pressable
                onPress={google}
                disabled={busy || googleBusy}
                style={({ pressed }) => [
                  styles.googleButton,
                  { borderColor: theme.border },
                  (pressed || googleBusy) && styles.pressed,
                ]}>
                {googleBusy ? (
                  <ActivityIndicator color={theme.text} />
                ) : (
                  <ThemedText type="smallBold">Continue with Google</ThemedText>
                )}
              </Pressable>
              <ThemedText type="small" themeColor="textSecondary" style={styles.googleNote}>
                Use the Google account you use with ClipKeep on your Mac, so both show the same
                library.
              </ThemedText>
            </>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safeArea: { flex: 1 },
  content: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: Spacing.four,
    gap: Spacing.three,
    maxWidth: 480,
    width: '100%',
    alignSelf: 'center',
  },
  header: { gap: Spacing.two, marginBottom: Spacing.two, alignItems: 'center' },
  logo: { width: 54, height: 54, borderRadius: 13 },
  wordmarkRow: { flexDirection: 'row' },
  wordmark: { fontFamily: FontFamilies.wordmark, fontSize: 22 },
  subtitle: { lineHeight: 20, textAlign: 'center' },
  card: {
    borderWidth: 1,
    borderRadius: 16,
    padding: Spacing.three,
    gap: Spacing.two,
  },
  fieldLabel: { fontSize: 11.5, fontWeight: '800', letterSpacing: 0.5 },
  syncLine: { textAlign: 'center' },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: Spacing.three,
    paddingVertical: 12,
    fontSize: 16,
    fontFamily: FontFamilies.sans[500],
  },
  primaryButton: {
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.45 },
  linkRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: Spacing.one,
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    marginTop: Spacing.one,
  },
  dividerLine: { flex: 1, height: 1 },
  googleButton: {
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    borderWidth: 1,
  },
  googleNote: { textAlign: 'center', lineHeight: 18 },
});
