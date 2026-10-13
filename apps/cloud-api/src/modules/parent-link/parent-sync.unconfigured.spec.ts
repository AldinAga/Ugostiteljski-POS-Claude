import { ParentSyncService } from './parent-sync.service';

describe('ParentSyncService without a parent connection', () => {
  it('does nothing and says so - it never reports a sync that did not happen', async () => {
    const db = new Proxy(
      {},
      {
        get: () => {
          throw new Error('db must not be touched');
        },
      }
    );
    const svc = new ParentSyncService(db as any, null, null as any);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);

    expect(svc.isConfigured()).toBe(false);
    expect(await svc.syncFeed()).toEqual({ configured: false, processed: 0 });
    expect(await svc.refreshAllLicences()).toEqual({ configured: false, refreshed: 0, failed: 0 });
    await svc.syncFeed();

    // Logged once, in Serbian, not once per poll.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('veza sa Centralnim adminom nije podešena');
  });
});
