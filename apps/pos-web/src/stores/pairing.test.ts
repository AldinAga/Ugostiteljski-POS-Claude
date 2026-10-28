import { beforeEach, describe, expect, it, vi } from 'vitest';

const { usePairingStore, PAIRING_MESSAGES } = await import('./pairing');
const { readDeviceCredential } = await import('@/utils/deviceCredential');

/** What the gateway hands an approved till once (GET /api/pairing/requests/:id, 'approved'). */
function approvedBody(
  overrides: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
) {
  return {
    device: {
      id: 'dev-1234abcd',
      siteId: 'site-1',
      name: 'Kasa 1',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '2026-08-24T09:00:00.000Z',
      updatedAt: '2026-08-24T09:00:00.000Z',
      ...overrides,
    },
    credential: 'a'.repeat(64),
    deviceType: 'pos',
    ...extra,
  };
}

function resetStore() {
  usePairingStore.setState({ deviceId: null, isPaired: false, errorKind: null, error: null });
}

describe('pairing store: storing an approval', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
  });

  it('persists the once-only credential, the tenant and the locator', () => {
    const ok = usePairingStore
      .getState()
      .acceptPairing(approvedBody({}, { locatorToken: 'b'.repeat(64) }) as never);

    expect(ok).toBe(true);
    expect(readDeviceCredential()).toMatchObject({
      deviceId: 'dev-1234abcd',
      credential: 'a'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: 'b'.repeat(64),
    });
    expect(usePairingStore.getState()).toMatchObject({ isPaired: true, error: null });
  });

  it('refuses a device with no tenant (gateway without TENANT_ID) and stores nothing', () => {
    const ok = usePairingStore.getState().acceptPairing(approvedBody({ tenantId: null }) as never);

    expect(ok).toBe(false);
    expect(readDeviceCredential()).toBeNull();
    expect(usePairingStore.getState().errorKind).toBe('unconfigured-gateway');
    expect(usePairingStore.getState().error).toBe(PAIRING_MESSAGES['unconfigured-gateway']);
  });

  it('refuses a kitchen screen, and an answer that names no type, and stores nothing', () => {
    for (const deviceType of ['kds', undefined]) {
      resetStore();
      const ok = usePairingStore
        .getState()
        .acceptPairing(approvedBody({}, { deviceType }) as never);
      expect(ok).toBe(false);
      expect(usePairingStore.getState().errorKind).toBe('kitchen-device');
      expect(readDeviceCredential()).toBeNull();
    }
  });

  it('unpair clears the credential', () => {
    usePairingStore.getState().acceptPairing(approvedBody() as never);
    usePairingStore.getState().unpair();
    expect(readDeviceCredential()).toBeNull();
    expect(usePairingStore.getState().isPaired).toBe(false);
  });
});

describe('a pairing stored without a tenant (older bundle)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it('is treated as unpaired: credential dropped, Serbian re-pair message', async () => {
    localStorage.setItem('pos_gateway_device_id', 'old-dev');
    localStorage.setItem('pos_gateway_device_credential', 'a'.repeat(64));

    const { usePairingStore: fresh } = await import('./pairing');

    expect(fresh.getState().isPaired).toBe(false);
    expect(fresh.getState().deviceId).toBeNull();
    expect(fresh.getState().error).toBe('Terminal treba ponovo povezati — zatražite odobrenje.');
    expect(localStorage.getItem('pos_gateway_device_id')).toBeNull();
    expect(localStorage.getItem('pos_gateway_device_credential')).toBeNull();
  });

  it('a complete pairing stays paired with no message', async () => {
    localStorage.setItem('pos_gateway_device_id', 'dev');
    localStorage.setItem('pos_gateway_device_credential', 'a'.repeat(64));
    localStorage.setItem('pos_gateway_device_tenant_id', 'tenant-1');

    const { usePairingStore: fresh } = await import('./pairing');

    expect(fresh.getState().isPaired).toBe(true);
    expect(fresh.getState().error).toBeNull();
  });
});

describe('pairing copy', () => {
  it('no pairing message names an admin, an env variable or a code to type', () => {
    for (const message of Object.values(PAIRING_MESSAGES)) {
      expect(message).not.toMatch(/admin/i);
      expect(message).not.toMatch(/TENANT_ID/);
      expect(message).not.toMatch(/\bkod/i);
    }
  });
});
