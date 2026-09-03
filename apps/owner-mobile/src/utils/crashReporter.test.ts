import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildCrashReport,
  computeRetryDelayMs,
  createCrashReporter,
  createDurableCrashQueue,
  installGlobalCrashHandlers,
  CRASH_QUEUE_KEY,
  crashFingerprint,
  httpTransport,
  noopTransport,
  parseRetryAfterMs,
  readCrashQueue,
  redactRoute,
  redactText,
  writeCrashQueue,
  CRASH_QUEUE_MAX_ENTRIES,
  CRASH_REPORT_SCHEMA_VERSION,
  REDACTED,
  type CrashQueueStorage,
  type CrashReport,
  type CrashReporter,
  type RNErrorUtilsLike,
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

  // Golden checks, inlined from apps/cloud-api/src/modules/telemetry/crash-report.dto.ts —
  // ERROR_NAME_RE and APP_VERSION_RE. An out-of-format value gets a 400 the
  // client treats as PERMANENTLY settled (never retried), so buildCrashReport
  // must sanitize into these formats rather than emit values that would fail
  // server-side validation.
  const SERVER_ERROR_NAME_RE = /^[A-Za-z0-9_. :-]{1,200}$/;
  const SERVER_APP_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,49}$/;

  it('sanitizes an out-of-format appVersion into the server-accepted shape', () => {
    const report = buildCrashReport({
      ...base,
      appVersion: '1.4.0 (build 42)',
      error: new Error('boom'),
      url: '/',
    });
    expect(report.appVersion).toMatch(SERVER_APP_VERSION_RE);
  });

  it('sanitizes an out-of-format error.name into the server-accepted shape', () => {
    const error = new Error('boom');
    error.name = 'My<Weird>Error!!!';
    const report = buildCrashReport({ ...base, error, url: '/' });
    expect(report.error.name).toMatch(SERVER_ERROR_NAME_RE);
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
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
      outcome: 'settled',
    });
  });

  it('treats 404 (route not implemented yet) as settled, so nothing accumulates', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
      outcome: 'settled',
    });
  });

  it('treats a network failure as transient, so it can be queued', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
      outcome: 'retry',
    });
  });

  it('treats 5xx as transient', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
      outcome: 'retry',
    });
  });

  // The defect this task fixes (docs/crash-reporting.md, PLAN.md section A):
  // `429` used to fall into the `>= 400 && < 500` "permanent" bucket and get
  // dropped. Reverting the `response.status === 429` branch in
  // `httpTransport` back to that old check makes this test fail (verified
  // locally, then reverted — see the Task 6 report).
  it('treats 429 as transient (retry), not a permanent rejection', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 429, headers: { get: () => null } });
    const result = await httpTransport('/crash', { fetchImpl } as never)(report);
    expect(result.outcome).toBe('retry');
  });

  it('parses a numeric Retry-After (delta-seconds) into retryAfterMs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (name: string) => (name === 'Retry-After' ? '5' : null) },
    });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
      outcome: 'retry',
      retryAfterMs: 5_000,
    });
  });

  it('parses an HTTP-date Retry-After into retryAfterMs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: {
        get: (name: string) => (name === 'Retry-After' ? 'Wed, 21 Oct 2026 07:28:20 GMT' : null),
      },
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-21T07:28:00.000Z'));
    try {
      await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
        outcome: 'retry',
        retryAfterMs: 20_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to no hint (jittered default) when Retry-After is absent or malformed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (name: string) => (name === 'Retry-After' ? 'not-a-valid-value' : null) },
    });
    await expect(httpTransport('/crash', { fetchImpl } as never)(report)).resolves.toEqual({
      outcome: 'retry',
    });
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

describe('parseRetryAfterMs', () => {
  it('clamps delta-seconds to the 30-minute ceiling', () => {
    expect(parseRetryAfterMs('999999')).toBe(30 * 60 * 1000);
  });

  it('returns undefined for a missing header', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
  });

  it('returns undefined for a malformed header (neither delta-seconds nor a date)', () => {
    expect(parseRetryAfterMs('banana')).toBeUndefined();
  });
});

describe('computeRetryDelayMs', () => {
  it('never returns a delay shorter than a server-supplied Retry-After floor', () => {
    const floor = 20 * 60 * 1000;
    for (let i = 0; i < 25; i++) {
      expect(computeRetryDelayMs(0, floor)).toBeGreaterThanOrEqual(floor);
    }
  });

  it('stays within the 30-minute ceiling when no floor is supplied, even at a high attempt count', () => {
    for (let i = 0; i < 25; i++) {
      expect(computeRetryDelayMs(10)).toBeLessThanOrEqual(30 * 60 * 1000);
    }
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
  // report()/flush() schedule a real retry timer whenever the transport
  // returns `retry`. Fake timers keep those from becoming dangling handles
  // and let the timer-ownership tests below control time explicitly.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is disabled and silent when no endpoint and no transport are configured', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({ app: 'owner-mobile', appVersion: '1', storage });
    expect(reporter.enabled).toBe(false);
    await reporter.report(new Error('boom'));
    expect(storage.dump()).toBeNull();
  });

  it('noopTransport settles everything', async () => {
    await expect(noopTransport({} as CrashReport)).resolves.toEqual({ outcome: 'settled' });
  });

  it('queues a report when the transport reports a transient failure', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => ({ outcome: 'retry' }),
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
      transport: async () => ({ outcome: 'settled' }),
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
      transport: async () => ({ outcome: 'retry' }),
    });
    const error = new Error('same crash');
    error.stack = 'Error: same crash\n    at Till (Till.tsx:1:1)';
    await reporter.report(error);
    await reporter.report(error);
    await reporter.report(error);
    expect(readCrashQueue(storage)).toHaveLength(1);
  });

  // PLAN.md B0 / R3: the queue's dedupe key must match the server's exactly —
  // (app, appVersion, fingerprint), not fingerprint alone. Before this fix,
  // `queue.some((q) => q.fingerprint === report.fingerprint)` collapsed a v2
  // report for the same crash into an already-queued v1 report, so a
  // regression reintroduced in a later release never reached the server as
  // the new incident it actually is.
  it('keeps both a v1 and a v2 report queued for the same fingerprint (composite dedupe key)', async () => {
    const storage = memoryStorage();
    const error = new Error('same crash across releases');
    error.stack = 'Error: same crash across releases\n    at Till (Till.tsx:1:1)';

    const v1 = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1.0.0',
      storage,
      transport: async () => ({ outcome: 'retry' }),
    });
    const v2 = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '2.0.0',
      storage,
      transport: async () => ({ outcome: 'retry' }),
    });

    await v1.report(error);
    await v2.report(error);

    const queued = readCrashQueue(storage);
    expect(queued).toHaveLength(2);
    expect(queued.map((q) => q.appVersion).sort()).toEqual(['1.0.0', '2.0.0']);
    // Same fingerprint (the point of the test): only appVersion differs.
    expect(new Set(queued.map((q) => q.fingerprint)).size).toBe(1);
  });

  it('drains the queue on flush once the network returns', async () => {
    const storage = memoryStorage();
    let online = false;
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => (online ? { outcome: 'settled' } : { outcome: 'retry' }),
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
      transport: async () => ({ outcome: 'retry' }),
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
      transport: async () => ({ outcome: 'retry' }),
    });
    await expect(reporter.report(new Error('boom'))).resolves.toBeUndefined();
    await expect(reporter.flush()).resolves.toBeUndefined();
  });

  // PLAN.md section A / R2: firing all 20 queued reports at a server that
  // just said 429 is a thundering-herd amplifier. The drain must stop at the
  // first retry-worthy response and leave the rest queued for backoff.
  it('stops draining the batch at the first retry-worthy response, leaving the rest queued', async () => {
    const storage = memoryStorage();
    const reports = [
      buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error('a') }),
      buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error('b') }),
      buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error('c') }),
    ];
    writeCrashQueue(storage, reports);

    const attempted: string[] = [];
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async (report) => {
        attempted.push(report.error.message);
        return { outcome: 'retry', retryAfterMs: 5_000 };
      },
    });

    await reporter.flush();

    expect(attempted).toEqual(['a']); // only the first report was ever sent
    expect(readCrashQueue(storage)).toHaveLength(3); // all three remain queued
  });

  it('a second flush() call while one is already running is a no-op, not queued', async () => {
    const storage = memoryStorage();
    writeCrashQueue(storage, [
      buildCrashReport({ app: 'owner-mobile', appVersion: '1', error: new Error('a') }),
    ]);

    let sendCount = 0;
    let releaseFirstSend: (() => void) | undefined;
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => {
        sendCount += 1;
        await new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
        return { outcome: 'settled' };
      },
    });

    // `flush()` runs synchronously up to the point where it awaits the
    // (deliberately unresolved) transport call, so by the time this line
    // returns, `releaseFirstSend` is already set.
    const first = reporter.flush();
    expect(releaseFirstSend).toBeDefined();
    const second = reporter.flush(); // must be a no-op: a drain is in flight

    releaseFirstSend!();
    await Promise.all([first, second]);

    expect(sendCount).toBe(1);
  });

  // PLAN.md R4 point 3: ONE scheduled drain, cancelled and rescheduled, never
  // stacked. Two crashes that both come back retry-worthy must leave exactly
  // one pending timer, not two.
  it('owns a single scheduled retry timer — rescheduled, never stacked', async () => {
    const storage = memoryStorage();
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage,
      transport: async () => ({ outcome: 'retry' }),
    });

    const first = new Error('first');
    first.stack = 'Error: first\n    at Till (Till.tsx:1:1)';
    await reporter.report(first);
    expect(vi.getTimerCount()).toBe(1);

    const second = new Error('second');
    second.stack = 'Error: second\n    at Till (Till.tsx:2:1)';
    await reporter.report(second);
    expect(vi.getTimerCount()).toBe(1); // rescheduled, not stacked
  });
});

describe('createDurableCrashQueue (React Native)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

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
      transport: async () => ({ outcome: 'retry' }),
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
      transport: async () => ({ outcome: 'retry' }),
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
        return { outcome: 'settled' };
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

// PLAN.md C2 / R4 point 7: the React boundary is authoritative for anything
// it catches; a global-sourced report is suppressed for a short window after
// a boundary report of the SAME composite key, and — independently — a
// runaway handler must not be able to flood sends of one key.
describe('createCrashReporter — double capture & flood guards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('suppresses a global-sourced report shortly after a boundary report of the same crash', async () => {
    const sent: string[] = [];
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: memoryStorage(),
      transport: async (r) => {
        sent.push(r.error.message);
        return { outcome: 'settled' };
      },
    });
    const error = new Error('same crash both paths');
    error.stack = 'Error: same crash both paths\n    at Till (Till.tsx:1:1)';

    await reporter.report(error, undefined, { source: 'boundary' });
    await reporter.report(error, undefined, { source: 'global' });

    expect(sent).toEqual(['same crash both paths']); // the global copy was suppressed
  });

  it('does not apply the boundary-after-global suppression once the flood cooldown has expired', async () => {
    const sent: string[] = [];
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: memoryStorage(),
      transport: async (r) => {
        sent.push(r.error.message);
        return { outcome: 'settled' };
      },
    });
    const error = new Error('global then boundary');
    error.stack = 'Error: global then boundary\n    at Till (Till.tsx:1:1)';

    await reporter.report(error, undefined, { source: 'global' });
    vi.advanceTimersByTime(4_000); // past the flood cooldown, still inside a 5s window
    await reporter.report(error, undefined, { source: 'boundary' });

    // The boundary path is authoritative and is never itself suppressed by
    // the double-capture policy — only a global report can be suppressed.
    expect(sent).toEqual(['global then boundary', 'global then boundary']);
  });

  it('does not send a repeat GLOBAL report for the same key while the flood cooldown is active', async () => {
    const sent: string[] = [];
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: memoryStorage(),
      transport: async (r) => {
        sent.push(r.error.message);
        return { outcome: 'settled' };
      },
    });
    const error = new Error('flood');
    error.stack = 'Error: flood\n    at Till (Till.tsx:1:1)';

    await reporter.report(error, undefined, { source: 'global' });
    // still within the cooldown — must not send again
    await reporter.report(error, undefined, { source: 'global' });
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(5_000); // past both guard windows
    await reporter.report(error, undefined, { source: 'global' });
    expect(sent).toHaveLength(2);
  });

  // Reviewer finding (fix-round 1): the flood cooldown must never cause a
  // boundary-sourced report to be silently dropped just because a global
  // report for the SAME key was sent moments earlier — PLAN.md R4 point 7
  // says the boundary is authoritative, and losing its componentStack in
  // favour of an already-sent global report would invert that.
  it('does not drop a boundary report that arrives within the flood cooldown of an already-sent global report for the same key', async () => {
    const sentReports: CrashReport[] = [];
    const reporter = createCrashReporter({
      app: 'owner-mobile',
      appVersion: '1',
      storage: memoryStorage(),
      transport: async (r) => {
        sentReports.push(r);
        return { outcome: 'settled' };
      },
    });
    const error = new Error('boundary must win');
    error.stack = 'Error: boundary must win\n    at Till (Till.tsx:1:1)';

    await reporter.report(error, undefined, { source: 'global' });
    // Still well within SEND_COOLDOWN_MS (3s) — the boundary report must
    // still be sent, not swallowed by the flood guard.
    await reporter.report(error, 'component stack from boundary', { source: 'boundary' });

    expect(sentReports).toHaveLength(2);
    expect(sentReports[1]?.componentStack).toBe('component stack from boundary');
  });
});

describe('installGlobalCrashHandlers (RN ErrorUtils)', () => {
  afterEach(() => {
    // The duplicate-install guard flag lives on the global object (by design
    // — it must survive a module re-evaluation under Fast Refresh), so it
    // must be reset between tests in this same process.
    delete (globalThis as unknown as { __crashReporterGlobalHandlerInstalled__?: boolean })
      .__crashReporterGlobalHandlerInstalled__;
  });

  function stubReporter(
    reportImpl: (
      error: unknown,
      componentStack?: string,
      callOptions?: { source?: 'boundary' | 'global' }
    ) => Promise<void>
  ): CrashReporter {
    return { enabled: true, report: reportImpl, flush: async () => {} };
  }

  /** A minimal fake of RN's global ErrorUtils, injected rather than global. */
  function fakeErrorUtils(
    previous?: (error: Error, isFatal?: boolean) => void
  ): RNErrorUtilsLike & {
    handler?: (error: Error, isFatal?: boolean) => void;
  } {
    const utils: RNErrorUtilsLike & { handler?: (error: Error, isFatal?: boolean) => void } = {
      handler: previous,
      getGlobalHandler: () => utils.handler,
      setGlobalHandler: (h) => {
        utils.handler = h;
      },
    };
    return utils;
  }

  it('chains the previous handler rather than replacing it', async () => {
    const previousCalls: Array<[Error, boolean | undefined]> = [];
    const previous = (error: Error, isFatal?: boolean) => previousCalls.push([error, isFatal]);
    const utils = fakeErrorUtils(previous);

    const reportCalls: unknown[] = [];
    const reporter = stubReporter(async (error) => {
      reportCalls.push(error);
    });

    installGlobalCrashHandlers(reporter, utils);
    const error = new Error('native crash');
    utils.handler!(error, true);
    await Promise.resolve();

    expect(reportCalls).toEqual([error]);
    expect(previousCalls).toEqual([[error, true]]);
  });

  it('preserves isFatal — never swallows a fatal error into a non-fatal one', async () => {
    const previousCalls: Array<boolean | undefined> = [];
    const utils = fakeErrorUtils((_error, isFatal) => previousCalls.push(isFatal));
    const reporter = stubReporter(async () => {});

    installGlobalCrashHandlers(reporter, utils);
    utils.handler!(new Error('fatal'), true);
    await Promise.resolve();
    utils.handler!(new Error('non-fatal'), false);
    await Promise.resolve();

    expect(previousCalls).toEqual([true, false]);
  });

  it('rethrows a fatal error when no previous handler exists, rather than swallowing it', () => {
    const utils = fakeErrorUtils(undefined);
    const reporter = stubReporter(async () => {});

    installGlobalCrashHandlers(reporter, utils);
    expect(() => utils.handler!(new Error('fatal, nobody else to tell'), true)).toThrow(
      'fatal, nobody else to tell'
    );
  });

  it('does not install a second handler when called twice (Fast Refresh / remount guard)', async () => {
    const utils = fakeErrorUtils(undefined);
    const reportCalls: unknown[] = [];
    const reporter = stubReporter(async (error) => {
      reportCalls.push(error);
    });

    installGlobalCrashHandlers(reporter, utils);
    const handlerAfterFirstInstall = utils.handler;
    installGlobalCrashHandlers(reporter, utils); // simulates a Fast Refresh re-eval
    expect(utils.handler).toBe(handlerAfterFirstInstall); // unchanged — not re-wrapped

    utils.handler!(new Error('once only'), false);
    await Promise.resolve();
    expect(reportCalls).toHaveLength(1);
  });

  it('never lets a broken reporter throw back into ErrorUtils, and never gets stuck re-entrant', async () => {
    const utils = fakeErrorUtils(undefined);
    let callCount = 0;
    const reporter = stubReporter(async () => {
      callCount += 1;
      throw new Error('reporting pipeline itself is broken');
    });

    installGlobalCrashHandlers(reporter, utils);
    expect(() => utils.handler!(new Error('first'), false)).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    utils.handler!(new Error('second'), false);
    await Promise.resolve();

    expect(callCount).toBe(2); // each distinct call handled once, no extra recursive calls
  });

  it('is a no-op when no ErrorUtils global is available (e.g. plain node)', () => {
    const reporter = stubReporter(async () => {});
    expect(() => installGlobalCrashHandlers(reporter, undefined)).not.toThrow();
  });
});
