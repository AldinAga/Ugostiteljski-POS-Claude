import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ParentLinkJobsController } from './parent-link-jobs.controller';
import { ParentRequestError, ParentUnavailableError } from './parent-link.errors';

const sync = (impl: () => Promise<unknown>) =>
  ({ syncFeed: jest.fn(impl), refreshAllLicences: jest.fn(impl) }) as any;

describe('ParentLinkJobsController', () => {
  it('401 for a missing or wrong token, and never runs the sync', () => {
    const s = sync(async () => ({}));
    const c = new ParentLinkJobsController(s, 'right-token');
    expect(() => c.parentFeed(undefined)).toThrow(UnauthorizedException);
    expect(() => c.parentFeed('wrong-token')).toThrow(UnauthorizedException);
    expect(() => c.parentLicenceSweep('x')).toThrow(UnauthorizedException);
    expect(s.syncFeed).not.toHaveBeenCalled();
  });

  it('503 when the job token is not configured, even if the caller sends one', () => {
    const c = new ParentLinkJobsController(
      sync(async () => ({})),
      ''
    );
    expect(() => c.parentFeed('anything')).toThrow(ServiceUnavailableException);
  });

  it('503 when the parent is unavailable, so the worker job fails and retries', async () => {
    const c = new ParentLinkJobsController(
      sync(async () => {
        throw new ParentUnavailableError('pao');
      }),
      't'
    );
    await expect(c.parentFeed('t')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(c.parentLicenceSweep('t')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('503 (not a raw 500) when the parent refuses us, e.g. 401 after token rotation', async () => {
    const c = new ParentLinkJobsController(
      sync(async () => {
        throw new ParentRequestError('unauthorized', 401, 'tajna poruka roditelja');
      }),
      't'
    );
    const e: any = await c.parentFeed('t').catch((x) => x);
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.message).toContain('401');
    expect(e.message).not.toContain('tajna');
  });

  it('logs the outage at error level, so it is visible outside the HTTP status', async () => {
    const c = new ParentLinkJobsController(
      sync(async () => {
        throw new ParentUnavailableError('pao');
      }),
      't'
    );
    const spy = jest.spyOn((c as any).logger, 'error').mockImplementation(() => undefined);
    await c.parentFeed('t').catch(() => undefined);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('pao'));
    spy.mockClear();
    const c2 = new ParentLinkJobsController(
      sync(async () => {
        throw new ParentRequestError('unauthorized', 401);
      }),
      't'
    );
    const spy2 = jest.spyOn((c2 as any).logger, 'error').mockImplementation(() => undefined);
    await c2.parentFeed('t').catch(() => undefined);
    expect(spy2).toHaveBeenCalledWith(expect.stringContaining('401'));
  });

  it('returns the sync body (including stuck/skipped counts) on success', async () => {
    const body = {
      configured: true,
      processed: 0,
      skipped: 0,
      stuck: { seq: 1, attempts: 2, code: 'x' },
    };
    const c = new ParentLinkJobsController(
      sync(async () => body),
      't'
    );
    expect(await c.parentFeed('t')).toEqual(body);
  });
});
