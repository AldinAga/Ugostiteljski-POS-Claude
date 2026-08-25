import { describe, it, expect, vi } from 'vitest';
import {
  buildCrashReport,
  createCrashReporter,
  createDurableCrashQueue,
  CRASH_QUEUE_KEY,
  crashFingerprint,
  httpTransport,
  noopTransport,
  readCrashQueue,
  redactRoute,
  redactText,
  writeCrashQueue,
  CRASH_QUEUE_MAX_ENTRIES,
  CRASH_REPORT_SCHEMA_VERSION,
  REDACTED,
  type CrashQueueStorage,
  type CrashReport,
} from './crashReporter';

/** A real JWT-shaped string — this is what lives in localStorage.auth_token. */
const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwidGVuYW50SWQiOiJhYmMifQ.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';

function memoryStorage(initial?: string): CrashQueueStorage & { dump(): string | null } {
  let value: string | null = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_k, v) => {
      value = v;
    },
    removeItem: () => {
      value = null;
    },
    dump: () => value,
  };
}

describe('redactText', () => {
  it('strips a JWT anywhere in free text', () => {
    const out = redactText(`Request failed with token ${JWT} attached`);
    expect(out).not.toContain('eyJ');
    expect(out).toContain(REDACTED);
  });

  it('strips a Bearer credential but keeps the scheme visible', () => {
    expect(redactText('Authorization: Bearer sk_live_abcdef123456')).toBe(
      `Authorization: Bearer ${REDACTED}`
    );
  });

  it('strips sensitive query parameters while keeping the parameter name', () => {
    expect(redactText('GET /ws/kds?token=abc123&role=kds')).toBe(
      `GET /ws/kds?token=${REDACTED}&role=kds`
    );
  });

  it('leaves innocuous text alone (no false positives on versions or paths)', () => {
    const text = 'Failed at src/routes/PaymentPage.tsx:1.2.3 in vite 5.0.0';
    expect(redactText(text)).toBe(text);
  });
});

describe('redactRoute', () => {
  it('drops the query string wholesale, not just the sensitive parts', () => {
    expect(redactRoute('/orders?table=12&waiter=Ana&token=xyz')).toBe('/orders');
  });

  it('drops the fragment', () => {
    expect(redactRoute('/payment#receipt-4821')).toBe('/payment');
  });

  it('templates tenant UUIDs out of the path', () => {
    expect(redactRoute('/tenants/3f2504e0-4f89-41d3-9a0c-0305e82c3301/orders')).toBe(
      '/tenants/:id/orders'
    );
  });

  it('templates numeric ids', () => {
    expect(redactRoute('/orders/4821/items/7')).toBe('/orders/:id/items/:id');
  });

  it('templates long opaque segments', () => {
    expect(redactRoute('/receipt/AbcdefghijklmnopqrstuvwxyzAB')).toBe('/receipt/:id');
  });

  it('strips the origin from an absolute URL', () => {
    expect(redactRoute('https://pos.example.rs/orders/12?token=abc')).toBe('/orders/:id');
  });

  it('keeps the first segment of a custom-scheme deep link (no authority)', () => {
    // Regression: an earlier version treated `reports` as a host and reported
    // every deep link as `/:id`.
    expect(redactRoute('ugostiteljski://reports/3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(
      '/reports/:id'
    );
  });

  it('never emits an empty route', () => {
    expect(redactRoute('')).toBe('/');
    expect(redactRoute('https://pos.example.rs')).toBe('/');
  });
});

describe('buildCrashReport', () => {
  const base = {
    app: 'owner-mobile',
    appVersion: '0.1.0',
    now: () => new Date('2026-08-25T10:00:00.000Z'),
  };

  it('emits only allowlisted fields', () => {
    const report = buildCrashReport({
      ...base,
      error: new Error('boom'),
      url: '/orders/12',
      userAgent: 'Mozilla/5.0',
      viewport: { width: 1024, height: 768 },
      online: true,
    });

    expect(Object.keys(report).sort()).toEqual([
      'app',
      'appVersion',
      'context',
      'error',
      'fingerprint',
      'occurredAt',
      'schemaVersion',
    ]);
    expect(Object.keys(report.context).sort()).toEqual([
      'online',
      'route',
      'userAgent',
      'viewport',
    ]);
    expect(report.schemaVersion).toBe(CRASH_REPORT_SCHEMA_VERSION);
    expect(report.occurredAt).toBe('2026-08-25T10:00:00.000Z');
  });

  it('redacts a JWT that leaked into the error message', () => {
    const report = buildCrashReport({
      ...base,
      error: new Error(`401 from /api/v1/orders with Bearer ${JWT}`),
      url: '/orders',
    });
    expect(report.error.message).not.toContain('eyJ');
    expect(JSON.stringify(report)).not.toContain('eyJ');
  });

  it('redacts a JWT that leaked into the stack', () => {
    const error = new Error('render failed');
    error.stack = `Error: render failed\n    at parse (auth.ts:4:11) // token=${JWT}`;
    const report = buildCrashReport({ ...base, error, url: '/' });
    expect(report.error.stack).toBeDefined();
    expect(report.error.stack).not.toContain('eyJ');
  });

  it('redacts the component stack', () => {
    const report = buildCrashReport({
      ...base,
      error: new Error('boom'),
      componentStack: `\n    at PaymentPage (Bearer ${JWT})`,
      url: '/',
    });
    expect(report.componentStack).not.toContain('eyJ');
  });

  it('never reports the tenant id from the URL', () => {
    const tenantId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const report = buildCrashReport({
      ...base,
      error: new Error('boom'),
      url: `https://pos.example.rs/tenants/${tenantId}/orders?token=${JWT}`,
    });
    expect(JSON.stringify(report)).not.toContain(tenantId);
    expect(report.context.route).toBe('/tenants/:id/orders');
  });

  it('caps a pathological stack instead of shipping a core dump', () => {
    const error = new Error('boom');
    error.stack = 'x'.repeat(50_000);
    const report = buildCrashReport({ ...base, error, url: '/' });
    expect(report.error.stack!.length).toBeLessThan(4_100);
    expect(report.error.stack).toContain('[truncated]');
  });

  it('survives a non-Error throw', () => {
    const report = buildCrashReport({ ...base, error: 'plain string throw', url: '/' });
    expect(report.error.message).toBe('plain string throw');
    expect(report.error.name).toBe('Error');
  });

  it('omits optional context rather than sending nulls', () => {
    const report = buildCrashReport({ ...base, error: new Error('boom'), url: '/' });
    expect(report.context).toEqual({ route: '/' });
    expect(report.componentStack).toBeUndefined();
  });
});

describe('crashFingerprint', () => {
  it('is stable for the same crash', () => {
    const a = crashFingerprint(
      'owner-mobile',
      'TypeError',
      'x is undefined',
      '/orders',
      'at f (a.ts)'
    );
    const b = crashFingerprint(
      'owner-mobile',
      'TypeError',
      'x is undefined',
      '/orders',
      'at f (a.ts)'
    );
    expect(a).toBe(b);
  });

  it('collapses varying ids in the message into one incident', () => {
    const a = crashFingerprint('owner-mobile', 'Error', 'Order 4821 not found', '/orders');
    const b = crashFingerprint('owner-mobile', 'Error', 'Order 4822 not found', '/orders');
    expect(a).toBe(b);
  });

  it('separates genuinely different crashes', () => {
    const a = crashFingerprint('owner-mobile', 'TypeError', 'x is undefined', '/orders');
    const b = crashFingerprint('owner-mobile', 'RangeError', 'x is undefined', '/orders');
    expect(a).not.toBe(b);
  });
});

describe('httpTransport', () => {
  const report = buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error('b') });

  it('treats 2xx as settled', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toBe(true);
  });

  it('treats 404 (route not implemented yet) as settled, so nothing accumulates', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toBe(true);
  });

  it('treats a network failure as transient, so it can be queued', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toBe(false);
  });

  it('treats 5xx as transient', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toBe(false);
  });

  it('never sends credentials along with the report', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    await httpTransport('/crash', { fetchImpl } as never)(report);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
    });
  });
});

describe('crash queue', () => {
  it('returns an empty queue for corrupt storage instead of throwing', () => {
    expect(readCrashQueue(memoryStorage('not json'))).toEqual([]);
    expect(readCrashQueue(memoryStorage('{"not":"an array"}'))).toEqual([]);
  });

  it('caps the queue, dropping the oldest entries', () => {
    const storage = memoryStorage();
    const reports = Array.from({ length: CRASH_QUEUE_MAX_ENTRIES + 5 }, (_, i) =>
      buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error(`e${i}`) })
    );
    writeCrashQueue(storage, reports);
    const stored = readCrashQueue(storage);
    expect(stored).toHaveLength(CRASH_QUEUE_MAX_ENTRIES);
    expect(stored.at(-1)?.error.message).toBe(`e${reports.length - 1}`);
  });

  it('swallows a quota error rather than throwing inside an error handler', () => {
    const storage: CrashQueueStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
    };
    expect(() => writeCrashQueue(storage, [])).not.toThrow();
  });
});

describe('createCrashReporter', () => {
  it('is disabled and silent when no endpoint and no transport are configured', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({ app: 'owner-mobile', appVersion: '1', storage });
    expect(reporter.enabled).toBe(false);
    await reporter.report(new Error('boom'));
    expect(storage.dump()).toBeNull();
  });

  it('noopTransport settles everything', async () => {
    await expect(noopTransport({} as CrashReport)).resolves.toBe(true);
  });

  it('queues a report when the transport reports a transient failure', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => false,
    });
    await reporter.report(new Error('offline crash'));
    const queued = readCrashQueue(storage);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.error.message).toBe('offline crash');
  });

  it('does not queue when the transport settles the report', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => true,
    });
    await reporter.report(new Error('boom'));
    expect(readCrashQueue(storage)).toHaveLength(0);
  });

  it('collapses a crash loop into a single queued incident', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => false,
    });
    const error = new Error('same crash');
    error.stack = 'Error: same crash\n    at Till (Till.tsx:1:1)';
    await reporter.report(error);
    await reporter.report(error);
    await reporter.report(error);
    expect(readCrashQueue(storage)).toHaveLength(1);
  });

  it('drains the queue on flush once the network returns', async () => {
    const storage = memoryStorage();
    let online = false;
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => online,
    });
    await reporter.report(new Error('crash while offline'));
    expect(readCrashQueue(storage)).toHaveLength(1);

    online = true;
    await reporter.flush();
    expect(readCrashQueue(storage)).toHaveLength(0);
    expect(storage.dump()).toBeNull();
  });

  it('keeps unsent reports queued when flush still fails', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => false,
    });
    await reporter.report(new Error('still offline'));
    await reporter.flush();
    expect(readCrashQueue(storage)).toHaveLength(1);
  });

  it('never rejects when the transport itself throws', async () => {
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: memoryStorage(),
      transport: async () => {
        throw new Error('transport exploded');
      },
    });
    await expect(reporter.report(new Error('boom'))).resolves.toBeUndefined();
  });

  it('works with storage disabled (private mode) without throwing', async () => {
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: null,
      transport: async () => false,
    });
    await expect(reporter.report(new Error('boom'))).resolves.toBeUndefined();
    await expect(reporter.flush()).resolves.toBeUndefined();
  });
});

describe('createDurableCrashQueue (React Native)', () => {
  function fakeStore() {
    const files = new Map<string, string>();
    return {
      files,
      read: async (k: string) => files.get(k) ?? null,
      write: async (k: string, v: string) => {
        files.set(k, v);
        return true;
      },
      remove: async (k: string) => {
        files.delete(k);
        return true;
      },
    };
  }

  it('reads nothing before hydrate and survives an empty store', async () => {
    const queue = createDurableCrashQueue(fakeStore());
    expect(queue.getItem(CRASH_QUEUE_KEY)).toBeNull();
    await queue.hydrate();
    expect(queue.getItem(CRASH_QUEUE_KEY)).toBeNull();
  });

  it('writes a queued report through to durable storage', async () => {
    const store = fakeStore();
    const queue = createDurableCrashQueue(store);
    await queue.hydrate();

    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: queue,
      transport: async () => false,
    });
    await reporter.report(new Error('crash on mobile data'));

    // Synchronous mirror is updated immediately...
    expect(readCrashQueue(queue)).toHaveLength(1);
    // ...and the write-through reached the durable store.
    await Promise.resolve();
    expect(store.files.get(CRASH_QUEUE_KEY)).toContain('crash on mobile data');
  });

  it('recovers a report written by a previous process run', async () => {
    const store = fakeStore();
    const first = createDurableCrashQueue(store);
    await first.hydrate();
    createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: first,
      transport: async () => false,
    });
    writeCrashQueue(first, [
      buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error('cold crash') }),
    ]);
    await Promise.resolve();

    // Simulate an app restart: brand new adapter over the same durable store.
    const second = createDurableCrashQueue(store);
    await second.hydrate();
    expect(readCrashQueue(second)).toHaveLength(1);

    const sent: string[] = [];
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: second,
      transport: async (r) => {
        sent.push(r.error.message);
        return true;
      },
    });
    await reporter.flush();
    expect(sent).toEqual(['cold crash']);
    expect(readCrashQueue(second)).toHaveLength(0);
  });

  it('never throws when the durable store rejects', async () => {
    const broken = {
      read: async () => {
        throw new Error('fs gone');
      },
      write: async () => {
        throw new Error('fs gone');
      },
      remove: async () => {
        throw new Error('fs gone');
      },
    };
    const queue = createDurableCrashQueue(broken);
    await expect(queue.hydrate()).resolves.toBeUndefined();
    expect(() => queue.setItem(CRASH_QUEUE_KEY, '[]')).not.toThrow();
    expect(() => queue.removeItem(CRASH_QUEUE_KEY)).not.toThrow();
  });
});

describe('deep-link route redaction (owner-mobile)', () => {
  it('strips a token from a deep link before it reaches the payload', () => {
    const report = buildCrashReport({
      app: 'owner-mobile',
      appVersion: '1',
      error: new Error('boom'),
      url: 'ugostiteljski://reports/3f2504e0-4f89-41d3-9a0c-0305e82c3301?token=abc&pin=1234',
    });
    expect(report.context.route).toBe('/reports/:id');
    expect(JSON.stringify(report)).not.toContain('1234');
  });
});
