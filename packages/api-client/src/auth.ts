/**
 * Auth helpers: token storage + refresh wiring for the api-client.
 *
 * The `AuthManager` provides the `getTokens` / `refreshToken` hooks that the
 * core client (`createApiClient`) consumes for token injection and 401 handling.
 */
import type { AuthTokens, AuthTokensNullable, CurrentUser } from './types';

export interface TokenStorage {
  get(): AuthTokensNullable | Promise<AuthTokensNullable>;
  set(tokens: AuthTokensNullable): void | Promise<void>;
  clear(): void | Promise<void>;
}

/** In-memory token storage (default when no other storage is provided). */
export class MemoryTokenStorage implements TokenStorage {
  private tokens: AuthTokensNullable = null;

  get(): AuthTokensNullable {
    return this.tokens;
  }

  set(tokens: AuthTokensNullable): void {
    this.tokens = tokens;
  }

  clear(): void {
    this.tokens = null;
  }
}

/** localStorage-backed token storage. Falls back to memory when unavailable. */
export class LocalStorageTokenStorage implements TokenStorage {
  private memory = new MemoryTokenStorage();
  private readonly key: string;

  constructor(key = 'pos.auth.tokens') {
    this.key = key;
  }

  get(): AuthTokensNullable {
    try {
      const raw = globalThis.localStorage?.getItem(this.key);
      if (!raw) return null;
      return JSON.parse(raw) as AuthTokens;
    } catch {
      return this.memory.get();
    }
  }

  set(tokens: AuthTokensNullable): void {
    this.memory.set(tokens);
    try {
      if (tokens) {
        globalThis.localStorage?.setItem(this.key, JSON.stringify(tokens));
      } else {
        globalThis.localStorage?.removeItem(this.key);
      }
    } catch {
      // Storage unavailable; memory storage still holds the tokens for this session.
    }
  }

  clear(): void {
    this.set(null);
  }
}

export interface AuthManagerOptions {
  storage?: TokenStorage;
  /** Function that calls the backend refresh endpoint. */
  refreshHandler: (refreshToken: string) => Promise<AuthTokens>;
  /** Called when refresh fails (e.g., to redirect to login). */
  onRefreshFailed?: (error: Error) => void;
}

/**
 * Coordinates token lifecycle: storage, expiry checks, and refresh.
 */
export class AuthManager {
  private readonly storage: TokenStorage;
  private readonly refreshHandler: (refreshToken: string) => Promise<AuthTokens>;
  private readonly onRefreshFailed?: (error: Error) => void;
  private refreshing: Promise<AuthTokens> | null = null;

  constructor(options: AuthManagerOptions) {
    this.storage = options.storage ?? new LocalStorageTokenStorage();
    this.refreshHandler = options.refreshHandler;
    this.onRefreshFailed = options.onRefreshFailed;
  }

  getTokens(): AuthTokensNullable {
    return this.storage.get();
  }

  async getTokensAsync(): Promise<AuthTokensNullable> {
    return this.storage.get();
  }

  setTokens(tokens: AuthTokensNullable): void {
    return this.storage.set(tokens);
  }

  async setTokensAsync(tokens: AuthTokensNullable): Promise<void> {
    return this.storage.set(tokens);
  }

  clearTokens(): void {
    return this.storage.clear();
  }

  isExpired(): boolean {
    const tokens = this.getTokens();
    if (!tokens?.accessTokenExpiresAt) return false;
    return new Date(tokens.accessTokenExpiresAt).getTime() <= Date.now();
  }

  /**
   * Return a valid token set, refreshing if the access token is near expiry.
   * Concurrent callers share a single in-flight refresh.
   */
  async ensureValidTokens(): Promise<AuthTokensNullable> {
    const tokens = await this.storage.get();
    if (!tokens) return null;

    if (tokens.accessTokenExpiresAt && new Date(tokens.accessTokenExpiresAt).getTime() > Date.now() + 5000) {
      return tokens;
    }

    return this.refresh();
  }

  async refresh(): Promise<AuthTokens> {
    if (this.refreshing) return this.refreshing;

    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<AuthTokens> {
    const tokens = await this.storage.get();
    if (!tokens?.refreshToken) {
      const err = new Error('No refresh token available');
      this.onRefreshFailed?.(err);
      throw err;
    }

    try {
      const fresh = await this.refreshHandler(tokens.refreshToken);
      await this.storage.set(fresh);
      return fresh;
    } catch (err) {
      await this.storage.clear();
      const error = err instanceof Error ? err : new Error('Token refresh failed');
      this.onRefreshFailed?.(error);
      throw error;
    }
  }

  /** Simple synchronous in-memory cache of the current user. */
  private currentUser: CurrentUser | null = null;
  getCurrentUser(): CurrentUser | null {
    return this.currentUser;
  }
  setCurrentUser(user: CurrentUser | null): void {
    this.currentUser = user;
  }
}
