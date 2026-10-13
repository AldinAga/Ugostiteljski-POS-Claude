import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ParentLinkJobsController } from './parent-link-jobs.controller';
import { ParentUnavailableError } from './parent-link.errors';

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
