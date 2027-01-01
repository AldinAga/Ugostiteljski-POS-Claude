import React, { createContext, useContext, useState, useCallback, useRef, ReactNode } from 'react';
import { User, AuthTokens, AuthState } from '../types';
import { useSecureStorage } from '../hooks/useSecureStorage';
import { STORAGE_KEYS } from '../constants';
import { authApi, type DiscoveredTenant } from '../api/authApi';
import { userFacingErrorText } from '../api/apiErrors';
import { apiClient } from '../api/client';
import { clearSessionData } from '../utils/sessionReset';
import { config } from '../utils/config';
import { registerPushIfEnabled, unregisterPush } from '../push/pushRegistration';
import { expoPushDeps } from '../push/expoPushDeps';
import { usePushStatus } from './PushStatusContext';
import { createDemoProbe } from '../utils/demoTenant';
import { createAuthFlow, type AuthFlow } from './authFlow';

/**
 * Session lifecycle notes (see src/api/authApi.ts for the full contract map):
 *
 * - cloud-api issues ONE short-lived access token from POST /auth/login and
 *   has no refresh endpoint, so there is no `refreshTokens()` here. An expired
 *   or rejected token clears the session and the user re-logs in.
 * - Logout cannot revoke the bearer token; it removes this device's push
 *   token server-side (best effort) and then clears the session locally.
 */
interface AuthContextType extends AuthState {
  /** Tenant je demo restoran (GET /auth/me). Greška ili nepoznato = false. */
  isDemo: boolean;
  /** Resolves `{ pickTenant }` when the email opens several tenants; otherwise signs in. */
  login: (email: string, password: string) => Promise<{ pickTenant: DiscoveredTenant[] } | void>;
  loginToTenant: (tenantId: string) => Promise<void>;
  cancelTenantPick: () => void;
  logout: () => Promise<void>;
  clearSessionExpired: () => void;
}

const initialState: AuthState = {
  user: null,
  tokens: null,
  isAuthenticated: false,
  isLoading: true,
  sessionExpired: false,
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [state, setState] = useState<AuthState>(initialState);
  const { getItem, setItem, removeItem } = useSecureStorage();
  const [isDemo, setIsDemo] = useState(false);
  const tokensRef = useRef<AuthTokens | null>(null);
  const demoProbeRef = useRef(createDemoProbe(setIsDemo));
  const startDemoProbe = useCallback(() => {
    void demoProbeRef.current.start(() => authApi.meRaw());
  }, []);
  const { setStatus: setPushStatus } = usePushStatus();

  // Fire-and-forget: a push problem must never block or fail sign-in. The
  // outcome (including "not in your plan") is shown in Settings instead.
  const startPushRegistration = useCallback(() => {
    // Flag OFF: no permission prompt, no request. Flag ON: silent, never asks for permission.
    registerPushIfEnabled(config.features.push, expoPushDeps)
      .then((s) => s && setPushStatus(s))
      .catch((err: unknown) =>
        setPushStatus({
          state: 'error',
          reason: userFacingErrorText(err, 'registracija nije uspela'),
        })
      );
  }, [setPushStatus]);

  const persistSession = useCallback(
    async (tokens: AuthTokens, user: User) => {
      // Novi nalog ne sme naslediti oznaku prethodnog dok se /auth/me ne vrati.
      demoProbeRef.current.reset();
      tokensRef.current = tokens;
      await setItem(STORAGE_KEYS.AUTH_TOKENS, JSON.stringify(tokens));
      await setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(user));
      setState({
        user,
        tokens,
        isAuthenticated: true,
        isLoading: false,
        sessionExpired: false,
      });
      startDemoProbe();
    },
    [setItem, startDemoProbe]
  );

  /**
   * Local-only session teardown. Used for explicit logout, for expired tokens
   * and for 401s alike — in every case all we can do client-side is forget the
   * token, because cloud-api has no revocation endpoint.
   *
   * Forgetting the token is NOT enough on the shared tablets this app runs on:
   * the durable snapshot cache would otherwise serve the previous employee's
   * alerts and revenue figures to the next one, on the first frame and across
   * restarts. See utils/sessionReset.ts.
   */
  const clearSession = useCallback(
    async (opts?: { expired?: boolean }) => {
      tokensRef.current = null;
      demoProbeRef.current.reset();
      try {
        await removeItem(STORAGE_KEYS.AUTH_TOKENS);
        await removeItem(STORAGE_KEYS.USER_DATA);
      } catch (error) {
        console.error('Error clearing storage:', error);
      }
      // Separate from the block above so a keychain error cannot skip it.
      await clearSessionData();
      setState({
        user: null,
        tokens: null,
        isAuthenticated: false,
        isLoading: false,
        sessionExpired: opts?.expired ?? false,
      });
    },
    [removeItem]
  );

  // The ordering rules (credentials held only while the picker is open, push
  // after persist, unregister before clear) live in authFlow.ts, where they
  // are tested. The refs keep one flow instance while its deps stay current.
  const persistRef = useRef(persistSession);
  persistRef.current = persistSession;
  const clearRef = useRef(clearSession);
  clearRef.current = clearSession;
  const pushRef = useRef(startPushRegistration);
  pushRef.current = startPushRegistration;
  const flowRef = useRef<AuthFlow | null>(null);
  if (flowRef.current === null) {
    flowRef.current = createAuthFlow({
      discover: (c) => authApi.discoverTenants(c),
      login: (c) => authApi.login(c),
      persistSession: ({ tokens, user }) => persistRef.current(tokens, user),
      startPushRegistration: () => pushRef.current(),
      // The bearer token cannot be revoked (cloud-api's /auth/logout is the
      // web cookie-session logout). The push token CAN be removed, and must
      // be while the bearer token still authenticates the DELETE.
      unregisterPush: () => unregisterPush(expoPushDeps()),
      clearSession: () => clearRef.current(),
    });
  }
  const flow = flowRef.current;

  const login = useCallback(
    async (email: string, password: string) => {
      setState((prev) => ({ ...prev, isLoading: true, sessionExpired: false }));
      try {
        const result = await flow.login(email, password);
        if (result) setState((prev) => ({ ...prev, isLoading: false }));
        return result;
      } catch (error) {
        setState((prev) => ({ ...prev, isLoading: false }));
        throw error;
      }
    },
    [flow]
  );

  const loginToTenant = useCallback(
    async (tenantId: string) => {
      setState((prev) => ({ ...prev, isLoading: true }));
      try {
        await flow.loginToTenant(tenantId);
      } catch (error) {
        setState((prev) => ({ ...prev, isLoading: false }));
        throw error;
      }
    },
    [flow]
  );

  const cancelTenantPick = useCallback(() => flow.cancelTenantPick(), [flow]);

  const logout = useCallback(async () => {
    setPushStatus(null);
    await flow.logout();
  }, [flow, setPushStatus]);

  const clearSessionExpired = useCallback(() => {
    setState((prev) => ({ ...prev, sessionExpired: false }));
  }, []);

  const initializeAuth = useCallback(async () => {
    try {
      const tokensJson = await getItem(STORAGE_KEYS.AUTH_TOKENS);
      const userJson = await getItem(STORAGE_KEYS.USER_DATA);

      if (tokensJson && userJson) {
        const tokens: AuthTokens = JSON.parse(tokensJson);
        const user: User = JSON.parse(userJson);
        tokensRef.current = tokens;

        if (tokens.expiresAt > Date.now() + 5000) {
          setState({
            user,
            tokens,
            isAuthenticated: true,
            isLoading: false,
            sessionExpired: false,
          });
          // Idempotent server-side (upsert per tenant+token); also picks up a
          // permission the owner granted in phone settings since last launch.
          startPushRegistration();
          startDemoProbe();
        } else {
          // Expired stored token. No silent refresh is possible (no refresh
          // token, no /auth/refresh route) — surface it as a re-login prompt.
          await clearSession({ expired: true });
        }
      } else {
        // Cold start with nobody signed in. Anything the snapshot cache just
        // hydrated has no legitimate owner — it can only be residue from a
        // sign-out whose flush was cut short by the app being killed. Free on
        // a genuine first launch (there is nothing to clear).
        await clearSessionData();
        setState((prev) => ({ ...prev, isLoading: false }));
      }
    } catch (error) {
      console.error('Error initializing auth:', error);
      setState((prev) => ({ ...prev, isLoading: false }));
    }
  }, [getItem, clearSession, startPushRegistration, startDemoProbe]);

  // Wire API client auth helpers once
  React.useEffect(() => {
    apiClient.configureAuth({
      getTokens: async () => tokensRef.current,
      onAuthFailure: () => {
        void clearSession({ expired: true });
      },
    });
  }, [clearSession]);

  React.useEffect(() => {
    void initializeAuth();
  }, [initializeAuth]);

  return (
    <AuthContext.Provider
      value={{
        ...state,
        isDemo,
        login,
        loginToTenant,
        cancelTenantPick,
        logout,
        clearSessionExpired,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
