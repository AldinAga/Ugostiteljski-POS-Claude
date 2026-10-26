import { beforeEach, describe, expect, it } from 'vitest';
import * as till from './deviceCredential';
// The kitchen screen's real module, not a copy: behind the site gateway both bundles run on one
// origin and share this one localStorage, which is exactly what this jsdom models.
import * as kitchen from '../../../kds-web/src/utils/deviceCredential';

const TILL = {
  deviceId: 'till-1',
  credential: 't'.repeat(64),
  tenantId: 'tenant-1',
  locatorToken: 'till-locator',
};
const KITCHEN = {
  deviceId: 'kds-1',
  credential: 'k'.repeat(64),
  tenantId: 'tenant-1',
  locatorToken: 'kds-locator',
};

describe('till and kitchen screen on one gateway origin', () => {
  beforeEach(() => localStorage.clear());

  it('pairing the kitchen screen leaves the till paired as itself', () => {
    till.saveDeviceCredential(TILL);
    kitchen.saveDeviceCredential(KITCHEN);

    expect(till.readDeviceCredential()).toEqual(TILL);
    expect(kitchen.readDeviceCredential()).toEqual(KITCHEN);
  });

  it('pairing the till leaves the kitchen screen paired as itself', () => {
    kitchen.saveDeviceCredential(KITCHEN);
    till.saveDeviceCredential(TILL);

    expect(kitchen.readDeviceCredential()).toEqual(KITCHEN);
    expect(till.readDeviceCredential()).toEqual(TILL);
  });

  it("dropping one app's credential (a revoke, a re-pair) leaves the other's", () => {
    till.saveDeviceCredential(TILL);
    kitchen.saveDeviceCredential(KITCHEN);

    kitchen.clearDeviceCredential();
    expect(till.readDeviceCredential()).toEqual(TILL);
    expect(kitchen.readDeviceCredential()).toBeNull();

    kitchen.saveDeviceCredential(KITCHEN);
    till.clearDeviceCredential();
    expect(kitchen.readDeviceCredential()).toEqual(KITCHEN);
    expect(till.readDeviceCredential()).toBeNull();
  });

  it('an unpaired app does not read the other app as its own', () => {
    kitchen.saveDeviceCredential(KITCHEN);
    expect(till.readDeviceCredential()).toBeNull();

    localStorage.clear();
    till.saveDeviceCredential(TILL);
    expect(kitchen.readDeviceCredential()).toBeNull();
  });

  it('neither app writes the legacy shared keys any more', () => {
    till.saveDeviceCredential(TILL);
    kitchen.saveDeviceCredential(KITCHEN);
    for (const key of Object.values(till.LEGACY_DEVICE_KEYS)) {
      expect(localStorage.getItem(key)).toBeNull();
    }
  });
});
