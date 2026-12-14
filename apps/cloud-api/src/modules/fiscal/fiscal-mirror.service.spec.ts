import { FiscalMirrorService } from './fiscal-mirror.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const OTHER_LOCATION = '33333333-3333-4333-8333-333333333333';

/**
 * Every case here must be decided from the payload and the authenticated identity alone, so the
 * database is a trap: any query is a failure. What the database does with a valid event (replay,
 * tenant-scoped lookups, constraints) is proven against real SQL in
 * test/postgres/fiscal-mirror-service.postgres.spec.ts.
 */
function trapDb() {
  return new Proxy(
    {},
    {
      get() {
        throw new Error('database must not be touched for an event that is refused up front');
      },
    }
  );
}

function created(o: Record<string, unknown> = {}) {
  return {
    id: 'a'.repeat(32),
    tenant_id: TENANT,
    location_id: LOCATION,
    order_id: null,
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 1000,
    invoice_number: 'N-1',
    status: 'succeeded',
    created_at: '2026-12-08T09:59:59.000Z',
    completed_at: '2026-12-08T10:00:00.000Z',
    ...o,
  };
}

describe('FiscalMirrorService: events refused before any query', () => {
  const service = new FiscalMirrorService(trapDb() as any);
  const apply = (
    payload: unknown,
    loc: string | undefined = LOCATION,
    type = 'fiscal.document.created'
  ) => service.apply(TENANT, type, payload as any, loc);

  it('refuses a payload tenant of another tenant (403 upstream)', async () => {
    expect(await apply(created({ tenant_id: OTHER_TENANT }))).toMatchObject({
      result: 'refused',
      code: 'SYNC_EVENT_TENANT_MISMATCH',
    });
  });

  it.each(['', null, undefined, 'not-a-uuid'])(
    'rejects, never guesses, a document whose tenant_id is %p',
    async (tenant_id) => {
      expect(await apply(created({ tenant_id }))).toMatchObject({ result: 'rejected' });
    }
  );

  it('refuses a location other than the device location', async () => {
    expect(await apply(created({ location_id: OTHER_LOCATION }))).toMatchObject({
      result: 'refused',
      code: 'SYNC_EVENT_LOCATION_MISMATCH',
    });
  });

  it.each([
    ['no gateway id', { id: '' }],
    ['an over-long gateway id', { id: 'x'.repeat(65) }],
    ['an unknown invoice type', { invoice_type: 'Bogus' }],
    ['an unknown transaction type', { transaction_type: 'Void' }],
    ['a negative total', { total_amount_minor: -5 }],
    ['a fractional total', { total_amount_minor: 10.5 }],
    ['a total beyond int4', { total_amount_minor: 2 ** 31 }],
    ['a succeeded document without an invoice number', { invoice_number: null }],
    ['an over-long invoice number', { invoice_number: 'n'.repeat(101) }],
    ['a created event whose status is not succeeded', { status: 'failed_terminal' }],
    ['unparseable tax_items', { tax_items: '{not json' }],
    ['tax_items that is not a list', { tax_items: '{"a":1}' }],
    ['an unparseable sdc_date_time', { sdc_date_time: 'yesterday-ish' }],
    ['no usable timestamp at all', { completed_at: null, created_at: null }],
    ['a non-uuid order id', { order_id: 'order-1' }],
    [
      'a gateway-keyed order id (order_key is the place for that)',
      { order_id: 'advance:' + 'a'.repeat(8) },
    ],
    ['a non-uuid employee id', { employee_id: 'emp-1' }],
    ['a non-uuid approver id', { approved_by_employee_id: 'mgr-1' }],
  ])('rejects %s', async (_name, o) => {
    const res = await apply(created(o as Record<string, unknown>));
    expect(res).toMatchObject({ result: 'rejected' });
    expect((res as { reason: string }).reason).not.toBe('');
  });

  it('rejects an unknown event type instead of mirroring it', async () => {
    expect(await apply(created(), LOCATION, 'fiscal.document.mystery')).toMatchObject({
      result: 'rejected',
    });
  });

  it('rejects a payload that is not an object', async () => {
    expect(await apply('nope')).toMatchObject({ result: 'rejected' });
  });
});
