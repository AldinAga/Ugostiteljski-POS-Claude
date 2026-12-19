import { ConflictException, NotFoundException } from '@nestjs/common';
import { LocationService } from './location.service';
import { LocationController } from './location.controller';
import { LegalEntityService } from './legal-entity.service';
import { LegalEntityController } from './legal-entity.controller';

// A foreign or nonexistent id reaches these services as an EMPTY result (the tenant predicate
// matched nothing). That must surface as 404, never as a blank 200/204.
// The fake only feeds back the rows it was told to; the tenant predicate itself is not evaluated.
function fakeDb(rows: unknown[]) {
  const chain: any = {};
  for (const m of ['select', 'from', 'update', 'set', 'delete', 'where']) chain[m] = () => chain;
  chain.limit = async () => rows;
  chain.returning = async () => rows;
  return chain;
}

describe('empty-200 sweep: location', () => {
  it('update 404s when nothing matched', async () => {
    await expect(new LocationService(fakeDb([])).update('x', {}, 't')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });
  it('delete 404s when nothing matched', async () => {
    await expect(new LocationService(fakeDb([])).delete('x', 't')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });
  it('delete succeeds for an own row', async () => {
    await expect(
      new LocationService(fakeDb([{ id: 'x' }])).delete('x', 't')
    ).resolves.toBeUndefined();
  });
  it('GET :id 404s when the service finds nothing', async () => {
    const ctrl = new LocationController({ findById: async () => undefined } as any);
    await expect(ctrl.findById({ tenantId: 't' }, 'x')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('empty-200 sweep: legal entity', () => {
  it('update 404s when nothing matched', async () => {
    await expect(new LegalEntityService(fakeDb([])).update('x', {}, 't')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });
  it('delete 404s when the entity is not the tenants', async () => {
    await expect(new LegalEntityService(fakeDb([])).delete('x', 't')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });
  it('delete answers 409 (not a 500) while locations are linked', async () => {
    await expect(
      new LegalEntityService(fakeDb([{ id: 'x' }])).delete('x', 't')
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('GET :id 404s when the service finds nothing', async () => {
    const ctrl = new LegalEntityController({ findById: async () => undefined } as any);
    await expect(ctrl.findById({ tenantId: 't' }, 'x')).rejects.toBeInstanceOf(NotFoundException);
  });
});
