import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// boot.ts runs on import, so each case sets up its mocks, imports it afresh and lets it settle.
const guardedStart = vi.fn();
vi.mock('./update/guarded-start.js', () => ({
  guardedStart: (opts: unknown) => guardedStart(opts),
  resolveInstallsRoot: async () => '/installs',
}));

describe('boot.ts exit codes', () => {
  let exit: any;

  beforeEach(() => {
    vi.resetModules();
    guardedStart.mockReset();
    exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('a start that fails exits 1, so the service recovery shows the crash', async () => {
    guardedStart.mockRejectedValue(new Error('boom'));
    await import('./boot.js');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('a restart request exits 75 (RESTART_EXIT_CODE), not 0 and not 1', async () => {
    guardedStart.mockImplementation(async (opts: { restart: () => void }) => opts.restart());
    await import('./boot.js');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(75));
    expect(exit).not.toHaveBeenCalledWith(1);
  });

  it('hands the resolved installs root to guardedStart', async () => {
    guardedStart.mockResolvedValue(undefined);
    await import('./boot.js');
    await vi.waitFor(() =>
      expect(guardedStart).toHaveBeenCalledWith(
        expect.objectContaining({ installsRoot: '/installs' })
      )
    );
    expect(exit).not.toHaveBeenCalled();
  });
});
