import { createContext, useContext, useState, useEffect, ReactNode } from "react";
import { useAuthStore } from "@/stores/authStore";

interface AuthContextValue {
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (token: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface Props {
  children: ReactNode;
}

export function AuthProvider({ children }: Props) {
  const [isLoading, setIsLoading] = useState(true);
  const { token, setToken, clearToken } = useAuthStore();

  useEffect(() => {
    // Verify existing token on mount
    const verifyAuth = async () => {
      if (token) {
        // TODO: Verify token with API
        // For now, just check if token exists
        setIsLoading(false);
      } else {
        setIsLoading(false);
      }
    };

    verifyAuth();
  }, [token]);

  const login = async (newToken: string): Promise<void> => {
    setToken(newToken);
    // TODO: Store in secure storage, call login API
  };

  const logout = async (): Promise<void> => {
    clearToken();
    // TODO: Call logout API, clear secure storage
  };

  if (isLoading) {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          background: "var(--color-bg-primary)",
          color: "var(--color-text-primary)",
          fontSize: "2rem",
        }}
      >
        Učitavanje...
      </div>
    );
  }

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated: !!token,
        isLoading,
        login,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
