import { describe, it, expect, beforeEach } from 'vitest';
import {
  CACHE_DIR_NAME,
  FileSystemDurableStore,
  MemoryDurableStore,
  type FileSystemLike,
} from './durableStore';

/**
 * The storage layer under the offline snapshot cache. expo-file-system is the
 * only durable store installable in this environment (AsyncStorage is not in
 * the pnpm store; expo-secure-store is keychain-backed with a ~2 KB Android
 * cap) — these tests pin the adapter's behaviour against a fake filesystem.
 */

/** Minimal in-memory stand-in for the expo-file-system surface we use. */
class FakeFileSystem implements FileSystemLike {
  documentDirectory: string | null = 'file:///documents/';
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
  readonly writes: string[] = [];
  failWrites = false;
  failReads = false;

  async getInfoAsync(uri: string) {
    return { exists: this.files.has(uri) || this.dirs.has(uri) };
  }
  async readAsStringAsync(uri: string) {
    if (this.failReads) throw new Error('read failed');
    const value = this.files.get(uri);
    if (value === undefined) throw new Error(`no such file ${uri}`);
    return value;
  }
  async writeAsStringAsync(uri: string, contents: string) {
    if (this.failWrites) throw new Error('disk full');
    this.files.set(uri, contents);
    this.writes.push(uri);
  }
  async deleteAsync(uri: string) {
    this.files.delete(uri);
  }
  async makeDirectoryAsync(uri: string) {
    this.dirs.add(uri);
  }
}

let fs: FakeFileSystem;
beforeEach(() => {
  fs = new FakeFileSystem();
});

describe('FileSystemDurableStore', () => {
  it('round-trips a value and reports itself durable', async () => {
    const store = new FileSystemDurableStore(fs);
    expect(store.durable).toBe(true);

    expect(await store.write('snapshots.v1', '{"a":1}')).toBe(true);
    expect(await store.read('snapshots.v1')).toBe('{"a":1}');
  });

  it('writes under documentDirectory (not the purgeable cache directory)', async () => {
    const store = new FileSystemDurableStore(fs);
    await store.write('k', 'v');
    expect(fs.writes[0]).toBe(`file:///documents/${CACHE_DIR_NAME}/k.json`);
    expect(fs.dirs.has(`file:///documents/${CACHE_DIR_NAME}/`)).toBe(true);
  });

  it('encodes keys so a cache key can never escape its directory', async () => {
    const store = new FileSystemDurableStore(fs);
    await store.write('analytics:daily/../../etc', 'v');
    const prefix = `file:///documents/${CACHE_DIR_NAME}/`;
    const uri = fs.writes[0]!;
    expect(uri.startsWith(prefix)).toBe(true);
    // The filename must contain no path separator at all, so '..' segments in a
    // cache key are inert text rather than a directory walk.
    expect(uri.slice(prefix.length)).toBe('analytics%3Adaily%2F..%2F..%2Fetc.json');
    expect(await store.read('analytics:daily/../../etc')).toBe('v');
  });

  it('returns null rather than throwing for a missing key', async () => {
    expect(await new FileSystemDurableStore(fs).read('nope')).toBeNull();
  });

  it('degrades to null/false instead of throwing when the filesystem fails', async () => {
    const store = new FileSystemDurableStore(fs);
    fs.failWrites = true;
    expect(await store.write('k', 'v')).toBe(false);

    fs.failWrites = false;
    await store.write('k', 'v');
    fs.failReads = true;
    expect(await store.read('k')).toBeNull();
  });

  it('removes a key', async () => {
    const store = new FileSystemDurableStore(fs);
    await store.write('k', 'v');
    expect(await store.remove('k')).toBe(true);
    expect(await store.read('k')).toBeNull();
  });
});

describe('MemoryDurableStore', () => {
  it('works but honestly reports that it is NOT durable', async () => {
    const store = new MemoryDurableStore();
    expect(store.durable).toBe(false);
    await store.write('k', 'v');
    expect(await store.read('k')).toBe('v');
  });
});
