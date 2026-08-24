import { describe, expect, it } from 'vitest';
import { asId } from './id-types';
import {
  createLocationContext,
  createTenantContext,
  hasLocation,
  requireLocation,
} from './context';

/**
 * Contract tests for tenant/location context.
 *
 * This object is the multi-tenancy boundary. It is threaded through every
 * request in cloud-api and site-gateway and its `tenant_id` ends up in the
 * WHERE clause of essentially every query. Two things matter:
 *
 *   - `hasLocation` is a type guard, so it is what stands between a
 *     tenant-scoped context and code that assumes `location_id` is present. If
 *     it ever returns true for a context without a location, `requireLocation`
 *     stops throwing and a location-scoped query runs with `location_id`
 *     undefined - which in SQL is a query across every location of the tenant.
 *   - The field names are snake_case and go on the wire between the gateway
 *     and the cloud. Renaming one silently drops the scope.
 */

const tenantId = asId<'TenantId'>('018f3b7a-1234-7000-8000-000000000001');
const locationId = asId<'LocationId'>('018f3b7a-1234-7000-8000-000000000002');
const userId = asId<'UserId'>('018f3b7a-1234-7000-8000-000000000003');
const deviceId = asId<'DeviceId'>('018f3b7a-1234-7000-8000-000000000004');

describe('createTenantContext', () => {
  it('produces the exact snake_case shape, with no location key', () => {
    const ctx = createTenantContext({ tenant_id: tenantId, correlation_id: 'corr_1' });
    expect(Object.keys(ctx).sort()).toEqual([
      'correlation_id',
      'device_id',
      'tenant_id',
      'user_id',
    ]);
    // Absent, not undefined: `hasLocation` uses an `in` check, so a
    // `location_id: undefined` key would be a different (and wrong) thing.
    expect('location_id' in ctx).toBe(false);
  });

  it('normalises omitted user and device to null rather than undefined', () => {
    // These are written to audit rows and serialised to JSON. `undefined`
    // disappears from JSON entirely; `null` survives as an explicit
    // "system/unattended action", which is the distinction auditing needs.
    const ctx = createTenantContext({ tenant_id: tenantId, correlation_id: 'corr_1' });
    expect(ctx.user_id).toBeNull();
    expect(ctx.device_id).toBeNull();
    expect(JSON.parse(JSON.stringify(ctx))).toEqual({
      tenant_id: tenantId,
      user_id: null,
      device_id: null,
      correlation_id: 'corr_1',
    });
  });

  it('keeps the values it is given and freezes the result', () => {
    const ctx = createTenantContext({
      tenant_id: tenantId,
      user_id: userId,
      device_id: deviceId,
      correlation_id: 'corr_1',
    });
    expect(ctx.tenant_id).toBe(tenantId);
    expect(ctx.user_id).toBe(userId);
    expect(ctx.device_id).toBe(deviceId);
    // Frozen so a downstream handler cannot re-point the context at another
    // tenant mid-request.
    expect(Object.isFrozen(ctx)).toBe(true);
  });
});

describe('createLocationContext', () => {
  it('adds location_id while carrying every tenant field through', () => {
    const tenantCtx = createTenantContext({
      tenant_id: tenantId,
      user_id: userId,
      device_id: deviceId,
      correlation_id: 'corr_1',
    });
    const locationCtx = createLocationContext(tenantCtx, locationId);

    expect(locationCtx.location_id).toBe(locationId);
    // Losing correlation_id here breaks distributed tracing at exactly the
    // point where a request enters location-scoped work.
    expect(locationCtx.tenant_id).toBe(tenantId);
    expect(locationCtx.user_id).toBe(userId);
    expect(locationCtx.device_id).toBe(deviceId);
    expect(locationCtx.correlation_id).toBe('corr_1');
    expect(Object.keys(locationCtx).sort()).toEqual([
      'correlation_id',
      'device_id',
      'location_id',
      'tenant_id',
      'user_id',
    ]);
  });

  it('does not mutate the tenant context it was derived from', () => {
    const tenantCtx = createTenantContext({ tenant_id: tenantId, correlation_id: 'corr_1' });
    createLocationContext(tenantCtx, locationId);
    // The tenant-scoped context must remain usable, and must remain
    // tenant-scoped - a shared mutable context would leak a location into
    // unrelated work on the same request.
    expect(hasLocation(tenantCtx)).toBe(false);
  });
});

describe('hasLocation / requireLocation', () => {
  it('says no for a tenant-only context', () => {
    const ctx = createTenantContext({ tenant_id: tenantId, correlation_id: 'corr_1' });
    expect(hasLocation(ctx)).toBe(false);
    // The throw is the safety net: a location-scoped query that ran with an
    // undefined location_id would silently span every location of the tenant.
    expect(() => requireLocation(ctx)).toThrow(/location context required/i);
  });

  it('says yes for a location context and returns it narrowed', () => {
    const ctx = createLocationContext(
      createTenantContext({ tenant_id: tenantId, correlation_id: 'corr_1' }),
      locationId
    );
    expect(hasLocation(ctx)).toBe(true);
    expect(requireLocation(ctx).location_id).toBe(locationId);
    expect(requireLocation(ctx)).toBe(ctx);
  });

  it('rejects a hand-built context whose location_id is present but undefined', () => {
    // Deserialising a context from JSON, or spreading a partial one, can
    // produce the key with no value. A bare `'location_id' in ctx` check would
    // call that a location context and hand `undefined` to the query layer.
    const ctx = { ...createTenantContext({ tenant_id: tenantId, correlation_id: 'c' }) } as Record<
      string,
      unknown
    >;
    ctx.location_id = undefined;
    expect(hasLocation(ctx as never)).toBe(false);
    expect(() => requireLocation(ctx as never)).toThrow(/location context required/i);
  });
});
