import Database from 'better-sqlite3';

export interface IntegrityResult {
  ok: boolean;
  /** SQLite's own words (or the open error). For the log only: it can carry paths. */
  detail: string;
}

/**
 * `PRAGMA integrity_check` on a database FILE, through its own handle. ok only when SQLite
 * answers exactly "ok": a file that cannot be opened, is not a database or is damaged is not ok,
 * and neither is anything unexpected -- the question is "can I trust this file", so every doubt
 * is a no. The handle is always closed before returning (Windows refuses to delete or rename an
 * open file, and the callers do exactly that next).
 */
export function integrityCheck(file: string): IntegrityResult {
  let db: Database.Database | null = null;
  try {
    // Not readonly: a backup is in WAL format, and a read-only handle leaves its -wal/-shm
    // behind, while a normal one removes them on close. Nothing here writes to the file.
    db = new Database(file, { fileMustExist: true });
    const rows = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const messages = rows.map((r) => r.integrity_check);
    return { ok: messages.length === 1 && messages[0] === 'ok', detail: messages.join('; ') };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db?.close();
  }
}
