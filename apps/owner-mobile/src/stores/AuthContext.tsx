import React, { createContext, useContext, useState, useCallback, useRef, ReactNode } from 'react';
import { User, AuthTokens, AuthState } from '../types';
import { useSecureStorage } from '../hooks/useSecureStorage';
import { STORAGE_KEYS } from '../constants';
import { authApi } from '../api/authApi';
import { apiClient } from '../api/client';

interface AuthContextType extends AuthState {
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshTokens: () => Promise<AuthTokens | null>;
}

const initialState: AuthState = {
  user: null,
  tokens: null,
  isAuthenticated: false,
  isLoading: true,
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [state, setState] = useState<AuthState>(initialState);
  const { getItem, setItem, removeItem } = useSecureStorage();
  const tokensRef = useRef<AuthTokens | null>(null);

  const persistSession = useCallback(
    async (tokens: AuthTokens, user: User) => {
      tokensRef.current = tokens;
      await setItem(STORAGE_KEYS.AUTH_TOKENS, JSON.stringify(tokens));
      await setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(user));
      setState({
        user,
        tokens,
        isAuthenticated: true,
        isLoading: false,
      });
    },
    [setItem]
  );

  const clearSession = useCallback(async () => {
    tokensRef.current = null;
    try {
      await removeItem(STORAGE_KEYS.AUTH_TOKENS);
      await removeItem(STORAGE_KEYS.USER_DATA);
    } catch (error) {
      console.error('Error clearing storage:', error);
    }
    setState({
      user: null,
      tokens: null,
      isAuthenticated: false,
      isLoading: false,
    });
  }, [removeItem]);

  const refreshTokens = useCallback(async (): Promise<AuthTokens | null> => {
    const current = tokensRef.current;
    if (!current?.refreshToken) {
      await clearSession();
      return null;
    }

    try {
      const next = await authApi.refresh(current.refreshToken);
      tokensRef.current = next;
      await setItem(STORAGE_KEYS.AUTH_TOKENS, JSON.stringify(next));
      setState((prev) => ({
        ...prev,
        tokens: next,
        isAuthenticated: true,
      }));
      return next;
    } catch (error) {
      console.error('Token refresh failed:', error);
      await clearSession();
      return null;
    }
  }, [clearSession, setItem]);

  const login = useCallback(
    async (email: string, password: string) => {
      setState((prev) => ({ ...prev, isLoading: true }));

      try {
        const { tokens, user } = await authApi.login({ email, password });
        await persistSession(tokens, user);
      } catch (error) {
        setState((prev) => ({ ...prev, isLoading: false }));
        throw error;
      }
    },
    [persistSession]
  );

  const logout = useCallback(async () => {
    const refreshToken = tokensRef.current?.refreshToken;
    try {
      await authApi.logout(refreshToken);
    } catch {
      // ignore
    }
    await clearSession();
  }, [clearSession]);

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
          });
        } else if (tokens.refreshToken) {
          // Try silent refresh
          try {
            const next = await authApi.refresh(tokens.refreshToken);
            tokensRef.current = next;
            await setItem(STORAGE_KEYS.AUTH_TOKENS, JSON.stringify(next));
            setState({
              user,
              tokens: next,
              isAuthenticated: true,
              isLoading: false,
            });
          } catch {
            await clearSession();
          }
        } else {
          await clearSession();
        }
      } else {
        setState((prev) => ({ ...prev, isLoading: false }));
      }
    } catch (error) {
      console.error('Error initializing auth:', error);
      setState((prev) => ({ ...prev, isLoading: false }));
    }
  }, [getItem, setItem, clearSession]);

  // Wire API client auth helpers once
  React.useEffect(() => {
    apiClient.configureAuth({
      getTokens: async () => tokensRef.current,
      refreshTokens,
      onAuthFailure: () => {
        void clearSession();
      },
    });
  }, [refreshTokens, clearSession]);

  React.useEffect(() => {
    void initializeAuth();
  }, [initializeAuth]);

  return (
    <AuthContext.Provider value={{ ...state, login, logout, refreshTokens }}>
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