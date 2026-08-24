import { CentralEntitlementService } from './central-entitlement.service';
import { chain } from './test-helpers';

describe('CentralEntitlementService', () => {
  let db: any;
  let service: CentralEntitlementService;

  const snapshotRow = {
    id: 'snap-1',
    tenantId: 'tenant-1',
    issuedAt: new Date('2026-08-10T12:00:00Z'),
    expiresAt: new Date('2026-09-10T12:00:00Z'),
    issuerKeyId: 'key_2026_q3',
    payload: {
      revision: 5,
      status: 'active',
      valid_from: '2026-08-10T12:00:00Z',
      valid_until: '2026-09-10T12:00:00Z',
      module_entitlements: [
        { moduleId: 'catalog', entitled: true },
        { moduleId: 'orders', entitled: true },
        { moduleId: 'payments', entitled: false },
      ],
    },
  };

  beforeEach(() => {
    db = { select: jest.fn() };
    service = new CentralEntitlementService(db);
  });

  describe('list', () => {
    it('paginates and maps each snapshot to EntitlementRevisionSummary, joined to the tenant name', async () => {
      // Two statements, not N+1: the page is a single leftJoin returning
      // { snapshot, tenantName }, then one count. There is no per-row tenant lookup.
      db.select
        .mockReturnValueOnce(chain([{ snapshot: snapshotRow, tenantName: 'Tenant One' }]))
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({ page: 1, pageSize: 10 });

      // Guards the fix: a third select would mean the N+1 lookup came back.
      expect(db.select).toHaveBeenCalledTimes(2);

      expect(result.total).toBe(1);
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({
        id: 'snap-1',
        tenantId: 'tenant-1',
        tenantName: 'Tenant One',
        revision: 5,
        status: 'ACTIVE',
        validFrom: '2026-08-10T12:00:00Z',
        validUntil: '2026-09-10T12:00:00Z',
        issuedAt: snapshotRow.issuedAt,
        keyId: 'key_2026_q3',
        moduleCount: 2, // only entitled:true rows count
        ackStatus: 'PENDING', // no real ack-tracking signal exists
      });
    });

    it('defaults status to EXPIRED for an unrecognized/missing payload status', async () => {
      const weird = { ...snapshotRow, payload: { ...snapshotRow.payload, status: 'bogus' } };
      // tenantName null models the leftJoin finding no matching tenant row.
      db.select
        .mockReturnValueOnce(chain([{ snapshot: weird, tenantName: null }]))
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('EXPIRED');
      expect(result.data[0].tenantName).toBeUndefined();
    });
  });
});
