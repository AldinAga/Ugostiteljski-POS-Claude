import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from '../../common/guards/jwt-auth.decorator';
import { SKIP_TENANCY_KEY } from '../../common/guards/tenancy.decorator';
import { isDailySummaryDue, localClock, tokensMatch } from './daily-summary';
import { InternalJobsController } from './internal-jobs.controller';

describe('isDailySummaryDue', () => {
  it('is due during 23:00-23:59 Belgrade time and returns the local date', () => {
    // 2026-09-28 21:30Z = 23:30 CEST
    expect(isDailySummaryDue(new Date('2026-09-28T21:30:00Z'), 'Europe/Belgrade')).toBe(
      '2026-09-28'
    );
    expect(isDailySummaryDue(new Date('2026-09-28T20:59:00Z'), 'Europe/Belgrade')).toBeNull();
    expect(isDailySummaryDue(new Date('2026-09-28T22:00:00Z'), 'Europe/Belgrade')).toBeNull();
  });

  it('uses the location timezone including DST', () => {
    // New York: 23:10 EST on 2026-11-02 (after DST end) = 04:10Z next day
    expect(isDailySummaryDue(new Date('2026-11-03T04:10:00Z'), 'America/New_York')).toBe(
      '2026-11-02'
    );
    // Same UTC instant in Belgrade is 05:10 -> not due
    expect(isDailySummaryDue(new Date('2026-11-03T04:10:00Z'), 'Europe/Belgrade')).toBeNull();
    // Belgrade winter (CET, UTC+1): 23:05 local = 22:05Z
    expect(isDailySummaryDue(new Date('2026-12-01T22:05:00Z'), 'Europe/Belgrade')).toBe(
      '2026-12-01'
    );
  });

  it('returns null for an invalid timezone instead of throwing', () => {
    expect(localClock(new Date(), 'Not/AZone')).toBeNull();
    expect(isDailySummaryDue(new Date(), 'Not/AZone')).toBeNull();
  });
});

describe('InternalJobsController', () => {
  const digest: any = { raiseDue: jest.fn().mockResolvedValue({ raised: 2, skipped: 1 }) };

  beforeEach(() => digest.raiseDue.mockClear());

  it('refuses with 503 when INTERNAL_JOB_TOKEN is not configured', async () => {
    const c = new InternalJobsController(digest, '');
    await expect(c.dailySummary('anything')).rejects.toBeInstanceOf(ServiceUnavailableException);
    // An empty configured token must not be matched by an empty header either.
    await expect(c.dailySummary('')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(digest.raiseDue).not.toHaveBeenCalled();
  });

  it('refuses a wrong or missing token with 401', async () => {
    const c = new InternalJobsController(digest, 'secret-token-123');
    await expect(c.dailySummary('wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.dailySummary('secret-token-12X')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.dailySummary(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(digest.raiseDue).not.toHaveBeenCalled();
  });

  it('runs the digest for the right token', async () => {
    const c = new InternalJobsController(digest, 'secret-token-123');
    await expect(c.dailySummary('secret-token-123')).resolves.toEqual({ raised: 2, skipped: 1 });
    expect(digest.raiseDue).toHaveBeenCalledTimes(1);
  });

  it('compares tokens without throwing on length mismatch', () => {
    expect(tokensMatch('abc', 'abcd')).toBe(false);
    expect(tokensMatch('abcd', 'abcd')).toBe(true);
    expect(tokensMatch('abce', 'abcd')).toBe(false);
  });

  it('bypasses the JWT and tenancy guards only because the token check replaces them', () => {
    const reflector = new Reflector();
    const handler = InternalJobsController.prototype.dailySummary;
    expect(reflector.getAllAndOverride(SKIP_AUTH_KEY, [handler, InternalJobsController])).toBe(
      true
    );
    expect(reflector.getAllAndOverride(SKIP_TENANCY_KEY, [handler, InternalJobsController])).toBe(
      true
    );
  });
});
