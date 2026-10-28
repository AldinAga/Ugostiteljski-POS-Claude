import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import { deleteLocalConfig, getLocalConfig, setLocalConfig } from '../core/local-config.js';

/**
 * After this many heartbeats that reported an offline-added row without the cloud listing it,
 * the cloud has refused it (an existing id is never re-parented) and the row is told so instead
 * of being promised a link that cannot come.
 */
export const OFFLINE_LINK_MAX_MISSES = 3;

const missKey = (id: string): string => `offline_link_misses_${id}`;

export function offlineLinkMisses(db: Database.Database, id: string): number {
  const n = Number(getLocalConfig(db, missKey(id)));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * What this gateway tells the cloud about its terminals on every heartbeat, and the reverse:
 * applying the terminals the cloud says are revoked.
 *
 * The cloud validates the body as a whole: ONE invalid entry (a non-UUID id, an empty name)
 * answers 400 and the gateway's whole heartbeat is lost, including its LAN addresses. So an
 * entry that cannot be sent is counted in `legacyTerminalCount` instead -- never dropped
 * silently, never sent to poison the beat, and never given an invented type or name.
 */

export interface ReportedTerminal {
  id: string;
  lastSeenAt: string | null;
  appVersion: string | null;
  offlinePaired?: {
    deviceType: 'pos' | 'kds';
    name: string;
    /** Who approved it on a till (v22+ rows); the cloud's audit log names this employee. */
    approvedByEmployeeId?: string;
  };
}

export interface TerminalReport {
  terminals: ReportedTerminal[];
  legacyTerminalCount: number;
}

// Cloud limits (DeviceHeartbeatDto).
const MAX_TERMINALS = 100;
const MAX_LEGACY = 500;
const MAX_NAME = 150;
const MAX_VERSION = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Row {
  id: string;
  name: string | null;
  device_type: string | null;
  origin: string | null;
  last_seen_at: string | null;
  app_version: string | null;
  approved_by_employee_id: string | null;
}

function isoOrNull(value: string | null): string | null {
  return value && !Number.isNaN(Date.parse(value)) ? value : null;
}

function versionOrNull(value: string | null): string | null {
  return value ? value.slice(0, MAX_VERSION) : null;
}

export function buildTerminalReport(db: Database.Database, logger: Logger): TerminalReport {
  // Revoked rows are gone as far as the cloud is concerned (it told us so, or the operator
  // unpaired them); reporting them would resurrect them in its list.
  const rows = db
    .prepare(
      `SELECT id, name, device_type, origin, last_seen_at, app_version, approved_by_employee_id
         FROM device WHERE status IS NULL OR status != 'revoked'`
    )
    .all() as Row[];

  const terminals: ReportedTerminal[] = [];
  let legacy = 0;

  for (const row of rows) {
    const base = {
      id: row.id,
      lastSeenAt: isoOrNull(row.last_seen_at),
      appVersion: versionOrNull(row.app_version),
    };
    const sendable = UUID.test(row.id);

    if (row.origin === 'cloud') {
      if (sendable) terminals.push(base);
      else legacy += 1; // A cloud row always has the cloud's UUID; anything else is damage.
      continue;
    }

    const name = row.name?.trim();
    if ((row.device_type === 'pos' || row.device_type === 'kds') && sendable && name) {
      terminals.push({
        ...base,
        offlinePaired: {
          deviceType: row.device_type,
          name: name.slice(0, MAX_NAME),
          // Only a UUID is sent: the cloud validates it as one, and one bad field would cost the
          // whole heartbeat. A row without one (pre-v22) simply names no approver.
          ...(row.approved_by_employee_id && UUID.test(row.approved_by_employee_id)
            ? { approvedByEmployeeId: row.approved_by_employee_id }
            : {}),
        },
      });
    } else {
      // Untyped (type unknown: inventing one would be fake) or typed but unsendable.
      legacy += 1;
    }
  }

  // Newest first so a site above the cap loses its stalest rows; never-seen rows go last.
  terminals.sort((a, b) => {
    if (a.lastSeenAt === b.lastSeenAt) return 0;
    if (a.lastSeenAt === null) return 1;
    if (b.lastSeenAt === null) return -1;
    return Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
  });
  if (terminals.length > MAX_TERMINALS) {
    logger.warn(
      { total: terminals.length, reported: MAX_TERMINALS },
      'More terminals than one heartbeat can carry; the least recently seen are left out'
    );
    terminals.length = MAX_TERMINALS;
  }

  return { terminals, legacyTerminalCount: Math.min(legacy, MAX_LEGACY) };
}

/**
 * Applies the revocations the cloud lists. An id that matches no local row (by local id or by
 * cloud_device_id) is ignored: the cloud lists every revoked child, including ones this gateway
 * never saw. One failing removal is logged and the rest still run.
 */
export async function applyRevokedTerminals(
  db: Database.Database,
  pairing: { removeDevice(deviceId: string): Promise<boolean> },
  logger: Logger,
  cloudIds: string[]
): Promise<void> {
  const find = db.prepare('SELECT id FROM device WHERE id = ? OR cloud_device_id = ?');
  const localIds = new Set<string>();
  for (const cloudId of cloudIds) {
    for (const row of find.all(cloudId, cloudId) as Array<{ id: string }>) localIds.add(row.id);
  }
  for (const localId of localIds) {
    try {
      await pairing.removeDevice(localId);
    } catch (err) {
      logger.error({ err, deviceId: localId }, 'Failed to remove a terminal the cloud revoked');
    }
  }
}

/**
 * Links the offline-paired rows the cloud says it now holds as children of this gateway: the
 * cloud's id for such a terminal IS the local id, so linking sets cloud_device_id = id. The
 * UPDATE is its own guard: only a local, still unlinked, unrevoked row moves, so a cloud-origin
 * row, a row linked to something else or a revoked one is never touched, and an id this gateway
 * never had matches nothing. The proxy answers TERMINAL_PENDING until this has run.
 */
export function applyLinkedOfflineTerminals(
  db: Database.Database,
  logger: Logger,
  ids: string[]
): void {
  const link = db.prepare(
    `UPDATE device SET cloud_device_id = id, updated_at = datetime('now')
      WHERE id = ? AND origin = 'local' AND cloud_device_id IS NULL
        AND (status IS NULL OR status != 'revoked')`
  );
  for (const id of ids) {
    try {
      if ((link.run(id).changes ?? 0) > 0) {
        deleteLocalConfig(db, missKey(id));
        logger.info({ deviceId: id }, 'Offline-added terminal is now linked to the cloud');
      }
    } catch (err) {
      logger.error({ err, deviceId: id }, 'Failed to link an offline-added terminal');
    }
  }
}

/**
 * Notes a heartbeat that reported these offline-added rows and got no listing for them. Only an
 * unlinked, unrevoked local row is counted; the count lives in local_config so it needs no
 * migration. The proxy turns the third miss into an honest refusal.
 */
export function applyUnlinkedOfflineTerminals(
  db: Database.Database,
  logger: Logger,
  ids: string[]
): void {
  const find = db.prepare(
    `SELECT 1 FROM device
      WHERE id = ? AND origin = 'local' AND cloud_device_id IS NULL
        AND (status IS NULL OR status != 'revoked')`
  );
  for (const id of ids) {
    try {
      if (!find.get(id)) continue;
      const misses = offlineLinkMisses(db, id) + 1;
      setLocalConfig(db, missKey(id), String(misses));
      if (misses === OFFLINE_LINK_MAX_MISSES) {
        logger.warn(
          { deviceId: id },
          'The cloud did not accept an offline-added terminal; it will be told to pair again'
        );
      }
    } catch (err) {
      logger.error({ err, deviceId: id }, 'Failed to note an unlinked offline-added terminal');
    }
  }
}
