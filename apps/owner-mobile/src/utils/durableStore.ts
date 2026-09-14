/**
 * Durable key/value blob storage for owner-mobile.
 *
 * WHY expo-file-system AND NOT THE OBVIOUS ALTERNATIVES:
 *  - @react-native-async-storage/async-storage is the usual choice, but it is
 *    not resolvable in this environment (`pnpm add --offline` fails with
 *    ERR_PNPM_NO_OFFLINE_META — it is absent from both the lockfile and the
 *    pnpm store). expo-file-system 17.0.1 IS in the store as an Expo SDK 51
 *    package and installs offline, so it is what we can actually ship.
 *  - expo-secure-store IS already a dependency but is the wrong tool: it is
 *    keychain/keystore-backed and Android caps a single entry at ~2 KB, far
 *    below a report or alert list. It is for tokens, not payloads.
 *
 * Everything here is best-effort by design: a storage failure must degrade the
 * app to its previous in-memory behaviour, never crash a screen. Callers get
 * `null`/`false`, not exceptions.
 */

export interface DurableStore {
  /** Stable name for logs/diagnostics. */
  readonly name: string;
  /** True when this store actually persists across process restarts. */
  readonly durable: boolean;
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<boolean>;
  remove(key: string): Promise<boolean>;
}

/**
 * Fallback used when no native filesystem is available (unit tests under plain
 * node, web, or an Expo build where the module failed to load). Honest about
 * itself: `durable` is false, so the UI can say so instead of implying a cold
 * start will find data.
 */
export class MemoryDurableStore implements DurableStore {
  readonly name = 'memory';
  readonly durable = false;
  private readonly entries = new Map<string, string>();

  async read(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async write(key: string, value: string): Promise<boolean> {
    this.entries.set(key, value);
    return true;
  }

  async remove(key: string): Promise<boolean> {
    this.entries.delete(key);
    return true;
  }
}

/**
 * The subset of expo-file-system this module uses. Declared structurally so
 * the module can be injected (and so this file typechecks under the plain-node
 * vitest harness, which has no native modules).
 */
export interface FileSystemLike {
  documentDirectory: string | null;
  getInfoAsync(uri: string): Promise<{ exists: boolean }>;
  readAsStringAsync(uri: string): Promise<string>;
  writeAsStringAsync(uri: string, contents: string): Promise<void>;
  deleteAsync(uri: string, options?: { idempotent?: boolean }): Promise<void>;
  makeDirectoryAsync(uri: string, options?: { intermediates?: boolean }): Promise<void>;
}

/** Sub-directory of documentDirectory that owner-mobile owns. */
export const CACHE_DIR_NAME = 'owner-cache';

/**
 * File-backed store. Lives under FileSystem.documentDirectory (app-private,
 * survives restarts, not user-visible) rather than cacheDirectory, which the
 * OS is free to purge under storage pressure — purging the offline snapshot is
 * exactly the failure mode §39 is trying to avoid.
 */
export class FileSystemDurableStore implements DurableStore {
  readonly name = 'expo-file-system';
  readonly durable = true;

  private readonly dir: string;
  private dirReady: Promise<void> | null = null;

  constructor(private readonly fs: FileSystemLike) {
    this.dir = `${fs.documentDirectory ?? ''}${CACHE_DIR_NAME}/`;
  }

  private async ensureDir(): Promise<void> {
    if (!this.dirReady) {
      this.dirReady = (async () => {
        const info = await this.fs.getInfoAsync(this.dir);
        if (!info.exists) {
          await this.fs.makeDirectoryAsync(this.dir, { intermediates: true });
        }
      })().catch((error) => {
        // Reset so a later call can retry rather than being poisoned forever.
        this.dirReady = null;
        throw error;
      });
    }
    return this.dirReady;
  }

  /**
   * Keys are app-controlled (`analytics:by-item:<uuid>:...`) but still contain
   * ':' and could contain '/', neither of which is safe in a filename. Encode
   * rather than trust.
   */
  private path(key: string): string {
    return `${this.dir}${encodeURIComponent(key)}.json`;
  }

  async read(key: string): Promise<string | null> {
    try {
      await this.ensureDir();
      const uri = this.path(key);
      const info = await this.fs.getInfoAsync(uri);
      if (!info.exists) return null;
      return await this.fs.readAsStringAsync(uri);
    } catch {
      return null;
    }
  }

  async write(key: string, value: string): Promise<boolean> {
    try {
      await this.ensureDir();
      await this.fs.writeAsStringAsync(this.path(key), value);
      return true;
    } catch {
      return false;
    }
  }

  async remove(key: string): Promise<boolean> {
    try {
      await this.fs.deleteAsync(this.path(key), { idempotent: true });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Resolve the best store available at runtime.
 *
 * expo-file-system is require()'d lazily and defensively: under the vitest
 * (plain node) harness the native module is absent, and a hard top-level
 * import would break every test file that transitively touches the cache.
 */
export function createDurableStore(): DurableStore {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- dynamic require avoids a hard dependency on the RN-only module in test harnesses
    const fs = require('expo-file-system') as FileSystemLike | undefined;
    if (fs && typeof fs.writeAsStringAsync === 'function' && fs.documentDirectory) {
      return new FileSystemDurableStore(fs);
    }
  } catch {
    // Fall through to the honest in-memory store.
  }
  return new MemoryDurableStore();
}
