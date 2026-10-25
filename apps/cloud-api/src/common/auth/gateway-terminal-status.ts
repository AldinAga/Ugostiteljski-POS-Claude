import { sql } from 'drizzle-orm';

/**
 * Is this kitchen screen STILL a live one? True only when the terminal and the gateway it hangs
 * off are both active, both in the given tenant, and the terminal is still in the location its
 * ticket was issued for. One query, so the two rows are read at the same instant and no
 * check-then-act gap exists between "terminal" and "gateway". Used by the WebSocket, which
 * authenticated once, at ticket time, and must notice a revocation that comes afterwards.
 */
export async function isKdsTerminalActive(
  db: any,
  p: { tenantId: string; terminalId: string; locationId: string }
): Promise<boolean> {
  const res: any = await db.execute(sql`
    SELECT t.id
      FROM devices t
      JOIN devices g ON g.id = t.parent_device_id AND g.tenant_id = t.tenant_id
     WHERE t.id = ${p.terminalId}::uuid
       AND t.tenant_id = ${p.tenantId}::uuid
       AND t.location_id = ${p.locationId}::uuid
       AND t.device_type = 'kds'
       AND t.status = 'active'
       AND g.device_type = 'site_gateway'
       AND g.status = 'active'
     LIMIT 1`);
  return (res.rows ?? res).length > 0;
}
