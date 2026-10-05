import { accessSync, constants, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

export interface ResolvedUploadsDir {
  dir: string;
  /** Set when the preferred directory was unwritable and the temp-dir fallback is in use. */
  fallbackReason?: string;
}

let cached: ResolvedUploadsDir | undefined;

function ensureWritable(dir: string): void {
  mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
}

/**
 * The one place that decides where local-disk uploads live, so the static
 * /uploads/ route in main.ts and ObjectStorageService can never disagree.
 *
 * Preferred: UPLOADS_DIR, else <cwd>/uploads. If that cannot be written --
 * the Docker image used to run as a non-root user under a root-owned /app,
 * which made every photo upload a bare 500 -- fall back to a directory under
 * the OS temp dir rather than refuse every upload. The fallback really
 * stores and serves the file (not fake success), but it does not survive a
 * container recreate, so the caller must log fallbackReason loudly.
 */
export function resolveUploadsDir(): ResolvedUploadsDir {
  if (cached) return cached;
  const preferred = process.env.UPLOADS_DIR || join(process.cwd(), 'uploads');
  try {
    ensureWritable(preferred);
    cached = { dir: preferred };
  } catch (err: any) {
    const fallback = join(tmpdir(), 'ugostiteljski-pos-uploads');
    ensureWritable(fallback);
    cached = {
      dir: fallback,
      fallbackReason: `${preferred} is not writable (${err?.code ?? err}); using ${fallback}, which is lost when the container is recreated`,
    };
  }
  return cached;
}

/** Test-only: forget the memoized decision so a spec can change UPLOADS_DIR. */
export function resetUploadsDirForTests(): void {
  cached = undefined;
}
