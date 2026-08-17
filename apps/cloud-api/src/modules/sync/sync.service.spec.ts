import { BadRequestException } from '@nestjs/common';
import { SyncService } from './sync.service';
import { SyncEventDto } from './sync.dto';

function makeInsertChain(returningRows: Array<{ id: string }>) {
  const onConflictDoNothing = jest.fn(() => ({
    returning: jest.fn().mockResolvedValue(returningRows),
  }));
  const values = jest.fn(() => ({ onConflictDoNothing }));
  return { values, onConflictDoNothing };
}

describe('SyncService', () => {
  let db: any;
  let service: SyncService;

  const dto: SyncEventDto = {
    eventId: 'outbox-row-1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    gatewayId: 'gw-1',
    aggregateType: 'test',
    aggregateId: 'agg-1',
    eventType: 'test.created',
    occurredAt: new Date().toISOString(),
    payload: { hello: 'world' },
  };

  beforeEach(() => {
    db = { insert: jest.fn() };
    service = new SyncService(db);
  });

  it('accepts a new event on first delivery', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(undefined, dto);

    expect(result).toEqual({ status: 'accepted', eventId: dto.eventId });
    expect(chain.values).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: dto.tenantId, eventId: dto.eventId, eventType: dto.eventType }),
    );
    expect(chain.onConflictDoNothing).toHaveBeenCalled();
  });

  it('is idempotent — a redelivery of the same (tenantId, eventId) resolves as a duplicate ack, not an error', async () => {
    // onConflictDoNothing means the INSERT affected 0 rows: .returning() comes back empty.
    const chain = makeInsertChain([]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(undefined, dto);

    expect(result).toEqual({ status: 'duplicate', eventId: dto.eventId });
  });

  it('falls back to the X-Tenant-ID header when the body omits tenantId', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });
    const { tenantId, ...bodyWithoutTenant } = dto;

    await service.ingestEvent('header-tenant', bodyWithoutTenant as SyncEventDto);

    expect(chain.values).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'header-tenant' }));
  });

  it('rejects an event with no tenant id anywhere', async () => {
    const { tenantId, ...bodyWithoutTenant } = dto;
    await expect(service.ingestEvent(undefined, bodyWithoutTenant as SyncEventDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});
