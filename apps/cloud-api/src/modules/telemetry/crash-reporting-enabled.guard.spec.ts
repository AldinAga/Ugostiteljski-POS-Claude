import { NotFoundException } from '@nestjs/common';
import { CrashReportingEnabledGuard } from './crash-reporting-enabled.guard';

function fakeConfigService(enabled: boolean | undefined) {
  return { get: jest.fn(() => enabled) } as any;
}

describe('CrashReportingEnabledGuard', () => {
  it('throws NotFoundException (404) when the flag is false', () => {
    const guard = new CrashReportingEnabledGuard(fakeConfigService(false));
    expect(() => guard.canActivate({} as any)).toThrow(NotFoundException);
  });

  it('throws NotFoundException (404) when the flag is unset', () => {
    const guard = new CrashReportingEnabledGuard(fakeConfigService(undefined));
    expect(() => guard.canActivate({} as any)).toThrow(NotFoundException);
  });

  it('allows the request through when the flag is true', () => {
    const guard = new CrashReportingEnabledGuard(fakeConfigService(true));
    expect(guard.canActivate({} as any)).toBe(true);
  });
});
