import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTheme } from '../stores/ThemeContext';
import { AuthStackParamList } from '../types';

type Nav = NativeStackNavigationProp<AuthStackParamList, 'ForgotPassword'>;

/**
 * Password reset is NOT implemented server-side.
 *
 * cloud-api's auth module (apps/cloud-api/src/modules/auth/auth.controller.ts)
 * exposes only POST /auth/register, POST /auth/login and GET /auth/me. There is
 * no `/auth/password-reset/request` route, so the previous version of this
 * screen collected an email, POSTed it to a 404, swallowed the error and told
 * the user "email poslat" — a lie.
 *
 * The screen is kept (it is linked from LoginScreen and the route exists in the
 * auth navigator) but the submit path is removed entirely: no input, no request,
 * an explicit "not yet available" message and a pointer to the administrator.
 * Restore the form once a real reset endpoint ships.
 */
export function ForgotPasswordScreen() {
  const { theme } = useTheme();
  const navigation = useNavigation<Nav>();

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.container, { backgroundColor: theme.colors.background }]}
    >
      <View style={styles.content}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.colors.text }]}>
          Zaboravljena lozinka
        </Text>

        <Text style={[styles.noticeText, { color: theme.colors.warning }]}>
          Resetovanje lozinke još nije dostupno.
        </Text>

        <Text style={[styles.description, { color: theme.colors.textSecondary }]}>
          Samostalno resetovanje lozinke trenutno nije podržano. Za novu lozinku obratite se
          administratoru vašeg naloga.
        </Text>

        <TouchableOpacity
          style={[styles.backButton, { borderColor: theme.colors.border }]}
          onPress={() => navigation.navigate('Login')}
          accessibilityRole="button"
          accessibilityLabel="Nazad na prijavu"
        >
          <Text style={[styles.backButtonText, { color: theme.colors.text }]}>
            Nazad na prijavu
          </Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  content: {
    width: '100%',
    maxWidth: 360,
    gap: 16,
  },
  title: {
    fontSize: 24,
    fontWeight: '600',
    textAlign: 'center',
  },
  description: {
    fontSize: 15,
    textAlign: 'center',
    lineHeight: 22,
    marginBottom: 8,
  },
  noticeText: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
  backButton: {
    height: 48,
    borderRadius: 8,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  backButtonText: {
    fontSize: 15,
    fontWeight: '500',
  },
});
