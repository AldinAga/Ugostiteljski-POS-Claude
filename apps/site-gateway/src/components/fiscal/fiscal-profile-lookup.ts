import { DEFAULT_COMPLIANCE_MODE } from '@platform/fiscal-rs';
import type Database from 'better-sqlite3';
import type { FiscalProfileRow } from './types.js';

export function lookupFiscalProfile(db: Database.Database, tenantId: string, locationId?: string) {
  if (!tenantId || !locationId) {
    return { activeProfile: null, complianceMode: DEFAULT_COMPLIANCE_MODE };
  }

  // Keep issuance on the first active row, even when another profile makes the policy stricter.
  const profiles = db
    .prepare(
      `SELECT * FROM fiscal_profiles
        WHERE tenant_id = ? AND location_id = ? AND active = 1 ORDER BY rowid`
    )
    .all(tenantId, locationId) as FiscalProfileRow[];
  const activeProfile = profiles[0] ?? null;
  const mode = activeProfile?.fiscal_compliance_mode;
  // A location can opt down from required only when all its active profiles agree.
  const complianceMode =
    (mode === 'optional' || mode === 'disabled') &&
    profiles.every((profile) => profile.fiscal_compliance_mode === mode)
      ? mode
      : DEFAULT_COMPLIANCE_MODE;
  return { activeProfile, complianceMode };
}
