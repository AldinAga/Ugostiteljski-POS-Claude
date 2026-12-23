import { BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { ErrorFilter } from './error.filter';

function makeHost(url = '/api/v1/orders', correlationId = 'corr-1') {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const response = { status };
  const request = { url, correlationId };
  const host: any = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  };
  return { host, status, json };
}

describe('ErrorFilter', () => {
  let filter: ErrorFilter;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    filter = new ErrorFilter();
    logSpy = jest.spyOn((filter as any).logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('passes an HttpException message through — those ARE intended for clients', () => {
    const { host, status, json } = makeHost();

    filter.catch(new NotFoundException('Order not found'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 404,
        message: 'Order not found',
        correlationId: 'corr-1',
        path: '/api/v1/orders',
      })
    );
  });

  it('preserves a ValidationPipe-style array message and its `error` field', () => {
    const { host, json } = makeHost();

    filter.catch(
      new BadRequestException({
        statusCode: 400,
        message: ['name must be a string'],
        error: 'Bad Request',
      }),
      host
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: ['name must be a string'],
        error: 'Bad Request',
      })
    );
  });

  it('forwards the machine-readable `code` and the `tenants` choice list of a deliberate body', () => {
    const { host, json } = makeHost();
    const tenants = [{ id: 't-1', name: 'Kafana' }];

    filter.catch(
      new HttpException(
        { code: 'tenant_choice_required', message: 'Izaberite restoran.', tenants },
        HttpStatus.CONFLICT
      ),
      host
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        code: 'tenant_choice_required',
        tenants,
        message: 'Izaberite restoran.',
      })
    );
  });

  it('forwards `reason` only when it is a documented licence reason', () => {
    for (const reason of ['expired', 'suspended', 'revoked', 'cancelled', 'unknown']) {
      const { host, json } = makeHost();
      filter.catch(new HttpException({ code: 'licence_blocked', reason }, 402), host);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ reason }));
    }
    for (const reason of ['interna-poruka', '', 42, null, { a: 1 }]) {
      const { host, json } = makeHost();
      filter.catch(new HttpException({ code: 'licence_blocked', reason }, 402), host);
      expect(json.mock.calls[0][0]).not.toHaveProperty('reason');
    }
  });

  it('reduces `tenants` to {id, name} strings: extra fields and malformed entries are dropped', () => {
    const { host, json } = makeHost();

    filter.catch(
      new HttpException(
        {
          code: 'tenant_choice_required',
          message: 'x',
          tenants: [
            { id: 't-1', name: 'Kafana', taxId: '123456789', passwordHash: 'leak' },
            { id: 7, name: 'bad id' },
            { id: 't-2' },
            null,
            'text',
          ],
        },
        HttpStatus.CONFLICT
      ),
      host
    );

    expect(json.mock.calls[0][0].tenants).toEqual([{ id: 't-1', name: 'Kafana' }]);
  });

  it('forwards nothing else from the body (no accidental leak of extra fields)', () => {
    const { host, json } = makeHost();

    filter.catch(
      new HttpException({ message: 'x', secret: 'do-not-send', code: 42 }, HttpStatus.BAD_REQUEST),
      host
    );

    const sent = json.mock.calls[0][0];
    expect(sent).not.toHaveProperty('secret');
    // a non-string code is not forwarded either
    expect(sent).not.toHaveProperty('code');
  });

  it('preserves a string-response HttpException', () => {
    const { host, json } = makeHost();

    filter.catch(new HttpException('Teapot', 418), host);

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 418, message: 'Teapot' })
    );
  });

  it('does NOT echo a raw database error message to the client', () => {
    const { host, status, json } = makeHost();
    const dbError = new Error(
      'duplicate key value violates unique constraint "idempotency_keys_tenant_key_idx"'
    );
    dbError.name = 'PostgresError';

    filter.catch(dbError, host);

    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    const envelope = json.mock.calls[0][0];
    expect(envelope).toMatchObject({
      statusCode: 500,
      message: 'Internal server error',
      error: 'Internal Server Error',
      correlationId: 'corr-1',
    });
    // The leak this filter used to have: schema/index/constraint names in the body.
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain('idempotency_keys_tenant_key_idx');
    expect(serialized).not.toContain('duplicate key');
    expect(serialized).not.toContain('PostgresError');
  });

  it('still logs the real error message and stack server-side', () => {
    const { host } = makeHost();
    const dbError = new Error('relation "orders" does not exist');

    filter.catch(dbError, host);

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0][0])).toContain('relation "orders" does not exist');
    // The Error itself, not `error.stack`: PinoLoggerService serializes it into
    // a structured `err` (type + message + stack + any driver-attached fields
    // such as a Postgres `code`/`constraint`), which a bare stack string loses.
    expect(logSpy.mock.calls[0][1]).toBe(dbError);
    expect(logSpy.mock.calls[0][1].stack).toBe(dbError.stack);
  });

  it('emits the correlationId alongside the error so the log joins to the envelope', () => {
    const { host, json } = makeHost('/api/v1/orders', 'corr-join-me');

    filter.catch(new Error('boom'), host);

    expect(json.mock.calls[0][0].correlationId).toBe('corr-join-me');
    expect(logSpy.mock.calls[0][2]).toEqual(
      expect.objectContaining({ correlationId: 'corr-join-me', statusCode: 500 })
    );
  });

  it('handles a thrown non-Error value with the same generic envelope', () => {
    const { host, json } = makeHost();

    filter.catch('something odd', host);

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        message: 'Internal server error',
        error: 'Internal Server Error',
      })
    );
    expect(logSpy).toHaveBeenCalled();
  });
});
