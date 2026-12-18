import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../stores/AuthContext';
import { useTheme } from '../stores/ThemeContext';
import { isValidEmail } from '../utils';
import { MIN_TOUCH_TARGET } from '../utils/contrast';
import { classifyApiError } from '../api/apiErrors';
import { AuthStackParamList } from '../types';

type Nav = NativeStackNavigationProp<AuthStackParamList, 'Login'>;

export function LoginScreen() {
  const { login, isLoading: authLoading, sessionExpired } = useAuth();
  const { theme } = useTheme();
  const navigation = useNavigation<Nav>();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const handleLogin = async () => {
    if (!email || !password) {
      setError('Molimo unesite email i lozinku');
      return;
    }
    if (!isValidEmail(email)) {
      setError('Unesite ispravan email');
      return;
    }

    setIsLoading(true);
    setError('');

    try {
      const result = await login(email.trim(), password);
      // The screen stays mounted under the picker (and briefly under the main
      // navigator); don't keep the plaintext password around once it is used.
      setPassword('');
      if (result && 'pickTenant' in result) {
        navigation.navigate('TenantPicker', { tenants: result.pickTenant });
      }
    } catch (err) {
      setError(loginErrorMessage(err));
    } finally {
      setIsLoading(false);
    }
  };

  const busy = isLoading || authLoading;

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.container, { backgroundColor: theme.colors.background }]}
      keyboardVerticalOffset={0}
    >
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <View style={styles.logoContainer}>
          <Text style={[styles.logoText, { color: theme.colors.accentText }]}>
            Ugostiteljski POS
          </Text>
          <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
            Prijava vlasnika
          </Text>
        </View>

        <View style={styles.formContainer}>
          {sessionExpired && !error ? (
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.errorText, { color: theme.colors.warning }]}
            >
              Sesija je istekla. Prijavite se ponovo.
            </Text>
          ) : null}

          {error ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              style={[styles.errorText, { color: theme.colors.error }]}
            >
              {error}
            </Text>
          ) : null}

          <View style={styles.inputGroup}>
            <Text style={[styles.label, { color: theme.colors.text }]}>Email</Text>
            <TextInput
              style={[
                styles.input,
                {
                  borderColor: theme.colors.inputBorder,
                  backgroundColor: theme.colors.surface,
                  color: theme.colors.text,
                },
              ]}
              accessibilityLabel="Email"
              placeholder="email@example.com"
              placeholderTextColor={theme.colors.textSecondary}
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              returnKeyType="next"
            />
          </View>

          <View style={styles.inputGroup}>
            <Text style={[styles.label, { color: theme.colors.text }]}>Lozinka</Text>
            <TextInput
              style={[
                styles.input,
                {
                  borderColor: theme.colors.inputBorder,
                  backgroundColor: theme.colors.surface,
                  color: theme.colors.text,
                },
              ]}
              accessibilityLabel="Lozinka"
              placeholder="********"
              placeholderTextColor={theme.colors.textSecondary}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              editable={!busy}
              returnKeyType="done"
              onSubmitEditing={() => void handleLogin()}
            />
          </View>

          <TouchableOpacity
            style={[
              styles.button,
              { backgroundColor: theme.colors.primary, opacity: busy ? 0.7 : 1 },
            ]}
            onPress={() => void handleLogin()}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel="Prijavi se"
            accessibilityState={{ disabled: busy, busy }}
          >
            {busy ? (
              <ActivityIndicator size="small" color={theme.colors.onPrimary} />
            ) : (
              <Text style={[styles.buttonText, { color: theme.colors.onPrimary }]}>Prijavi se</Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.linkButton}
            onPress={() => navigation.navigate('ForgotPassword')}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel="Zaboravili ste lozinku?"
          >
            <Text style={[styles.linkText, { color: theme.colors.accentText }]}>
              Zaboravili ste lozinku?
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.versionContainer}>
          <Text style={[styles.versionText, { color: theme.colors.textSecondary }]}>
            Verzija 0.1.0
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

/**
 * Only a 401 means wrong credentials. Calling a dropped connection or the
 * 5-per-minute throttle "wrong password" sends the owner off to reset a
 * password that was correct all along.
 */
function loginErrorMessage(err: unknown): string {
  switch (classifyApiError(err)) {
    case 'unauthorized':
      return 'Pogrešan email ili lozinka';
    case 'offline':
      return 'Nema internet konekcije';
    case 'rate_limited':
      return 'Previše pokušaja prijave. Sačekajte minut pa pokušajte ponovo.';
    case 'server':
      return 'Server trenutno nije dostupan. Pokušajte ponovo za nekoliko minuta.';
    default:
      return 'Prijava nije uspela. Pokušajte ponovo.';
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 24,
    paddingVertical: 40,
    justifyContent: 'center',
  },
  logoContainer: {
    alignItems: 'center',
    marginBottom: 48,
  },
  logoText: {
    fontSize: 32,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 16,
    marginTop: 8,
  },
  formContainer: {
    width: '100%',
    gap: 20,
  },
  inputGroup: {
    gap: 8,
  },
  label: {
    fontSize: 14,
    fontWeight: '500',
  },
  input: {
    height: 50,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 16,
    fontSize: 16,
  },
  errorText: {
    fontSize: 14,
    textAlign: 'center',
  },
  button: {
    height: 52,
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 8,
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '600',
  },
  linkButton: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: MIN_TOUCH_TARGET,
  },
  linkText: {
    fontSize: 14,
  },
  versionContainer: {
    alignItems: 'center',
    marginTop: 40,
    paddingTop: 20,
  },
  versionText: {
    fontSize: 12,
  },
});
