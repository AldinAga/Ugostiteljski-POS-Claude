import { CentralAuditService } from './central-audit.service';
import { chain } from './test-helpers';

describe('CentralAuditService', () => {
  let db: any;
  let service: CentralAuditService;

  const auditRow = {
    id: 'aud-1',
    tenantId: 'tenant-1',
    actorType: 'user',
    actorId: 'central-admin-1',
    action: 'tenant.suspend',
    resourceType: 'tenant',
    resourceId: 'tenant-1',
    locationId: null,
    metadata: { reason: 'Non-payment after notice' },
    ipAddress: '10.0.0.12',
    createdAt: new Date('2026-07-02T10:00:00Z'),
  };

  beforeEach(() => {
    db = { select: jest.fn() };
    service = new CentralAuditService(db);
  });

  describe('list', () => {
    it('returns real audit_logs rows newest-first, joining the tenant name', async () => {
      db.select
        .mockReturnValueOnce(chain([{ entry: auditRow, tenantName: 'Bistro Luna' }]))
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});

      expect(result).toMatchObject({ total: 1, page: 1, pageSize: 50, totalPages: 1 });
      expect(result.data[0]).toEqual({
        id: 'aud-1',
        actorId: 'central-admin-1',
        actorType: 'USER',
        actorName: null,
        tenantId: 'tenant-1',
        tenantName: 'Bistro Luna',
        locationId: null,
        action: 'tenant.suspend',
        entityType: 'tenant',
        entityId: 'tenant-1',
        reason: 'Non-payment after notice',
        ip: '10.0.0.12',
        createdAt: auditRow.createdAt,
      });
    });

    it('maps every audit_logs actor_type enum value to its frontend name', async () => {
      const pairs: Array<[string, string]> = [
        ['user', 'USER'],
        ['employee', 'EMPLOYEE'],
        ['system', 'SYSTEM'],
        ['device', 'DEVICE'],
        ['integration', 'INTEGRATION'],
      ];

      for (const [dbValue, frontend] of pairs) {
        db.select
          .mockReturnValueOnce(
            chain([{ entry: { ...auditRow, actorType: dbValue }, tenantName: null }])
          )
          .mockReturnValueOnce(chain([{ value: 1 }]));
        const result = await service.list({});
        expect(result.data[0].actorType).toBe(frontend);
      }
    });

    it('never invents a reason, actor name, or entity when the row has none', async () => {
      db.select
        .mockReturnValueOnce(
          chain([
            {
              entry: {
                ...auditRow,
                metadata: null,
                resourceType: null,
                resourceId: null,
                ipAddress: null,
                tenantId: null,
              },
              tenantName: null,
            },
          ])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});
      expect(result.data[0]).toMatchObject({
        reason: null,
        actorName: null,
        entityType: null,
        entityId: null,
        ip: null,
        tenantId: null,
        tenantName: null,
      });
    });

    it('reads the whole page in exactly two statements (page + COUNT), not one per row', async () => {
      const rows = Array.from({ length: 25 }, (_, i) => ({
        entry: { ...auditRow, id: `aud-${i}` },
        tenantName: 'Bistro Luna',
      }));
      db.select.mockReturnValueOnce(chain(rows)).mockReturnValueOnce(chain([{ value: 120 }]));

      const result = await service.list({ page: 2, pageSize: 25 });

      expect(db.select).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ total: 120, page: 2, pageSize: 25, totalPages: 5 });
    });

    it('clamps pageSize to the 200 the DTO allows and page to at least 1', async () => {
      db.select.mockReturnValue(chain([]));
      const result = await service.list({ page: -3, pageSize: 5000 });
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(200);
    });

    it('reports an empty trail honestly instead of returning placeholder rows', async () => {
      db.select.mockReturnValueOnce(chain([])).mockReturnValueOnce(chain([{ value: 0 }]));

      const result = await service.list({});
      expect(result.data).toEqual([]);
      expect(result.total).toBe(0);
    });
  });
});
