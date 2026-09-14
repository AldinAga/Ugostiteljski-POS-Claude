import { describe, it, expect } from 'vitest';
import {
  ApiClientError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  ServerError,
  TimeoutError,
  AbortError,
  NetworkError,
  TokenRefreshError,
} from './errors';

describe('ApiClientError', () => {
  it('stores statusCode, code, details and correlationId', () => {
    const err = new ApiClientError('boom', {
      statusCode: 418,
      code: 'TEAPOT',
      details: { foo: 'bar' },
      correlationId: 'req-1',
    });
    expect(err.message).toBe('boom');
    expect(err.statusCode).toBe(418);
    expect(err.code).toBe('TEAPOT');
    expect(err.details).toEqual({ foo: 'bar' });
    expect(err.correlationId).toBe('req-1');
    expect(err).toBeInstanceOf(Error);
  });

  it('fromResponse() maps a server error body into an ApiClientError', () => {
    const err = ApiClientError.fromResponse(
      { message: 'Invalid tenant', code: 'TENANT_INVALID', details: { tenantId: 't1' } },
      422,
      'corr-42'
    );
    expect(err.message).toBe('Invalid tenant');
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('TENANT_INVALID');
    expect(err.details).toEqual({ tenantId: 't1' });
    expect(err.correlationId).toBe('corr-42');
  });

  it('fromResponse() falls back to a generic message when the body has none', () => {
    const err = ApiClientError.fromResponse({} as never, 500);
    expect(err.message).toBe('API request failed');
  });
});

describe('typed error subclasses carry the right status code and error code', () => {
  it('UnauthorizedError -> 401 / UNAUTHORIZED', () => {
    const err = new UnauthorizedError();
    expect(err.statusCode).toBe(401);
    expect(err.code).toBe('UNAUTHORIZED');
    expect(err.name).toBe('UnauthorizedError');
    expect(err).toBeInstanceOf(ApiClientError);
  });

  it('ForbiddenError -> 403 / FORBIDDEN', () => {
    const err = new ForbiddenError();
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
  });

  it('NotFoundError -> 404 / NOT_FOUND', () => {
    const err = new NotFoundError();
    expect(err.statusCode).toBe(404);
    expect(err.code).toBe('NOT_FOUND');
  });

  it('ValidationError -> 400 / VALIDATION_ERROR, carries details', () => {
    const err = new ValidationError('bad field', { field: 'email' });
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.details).toEqual({ field: 'email' });
  });

  it('ServerError defaults to 500 but accepts a custom status', () => {
    expect(new ServerError().statusCode).toBe(500);
    expect(new ServerError('bad gateway', 502).statusCode).toBe(502);
  });

  it('TimeoutError -> 408 / TIMEOUT', () => {
    const err = new TimeoutError();
    expect(err.statusCode).toBe(408);
    expect(err.code).toBe('TIMEOUT');
  });

  it('AbortError -> ABORTED, no fixed status code', () => {
    const err = new AbortError();
    expect(err.code).toBe('ABORTED');
    expect(err.statusCode).toBeUndefined();
  });

  it('NetworkError carries the underlying cause', () => {
    const cause = new Error('ECONNRESET');
    const err = new NetworkError('unreachable', cause);
    expect(err.code).toBe('NETWORK_ERROR');
    expect(err.cause).toBe(cause);
  });

  it('TokenRefreshError -> TOKEN_REFRESH_FAILED', () => {
    const err = new TokenRefreshError();
    expect(err.code).toBe('TOKEN_REFRESH_FAILED');
  });

  it('every subclass is distinguishable via instanceof for error-mapping logic', () => {
    const errors = [
      new UnauthorizedError(),
      new ForbiddenError(),
      new NotFoundError(),
      new ValidationError('x'),
      new ServerError(),
      new TimeoutError(),
      new AbortError(),
      new NetworkError(),
      new TokenRefreshError(),
    ];
    for (const err of errors) {
      expect(err).toBeInstanceOf(ApiClientError);
      expect(err).toBeInstanceOf(Error);
    }
  });
});
