import { HttpParentLinkClient } from './parent-link.client';
import {
  ParentLicenceUnknownError,
  ParentRequestError,
  ParentUnavailableError,
} from './parent-link.errors';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function clientWith(fetchImpl: jest.Mock) {
  return new HttpParentLinkClient('http://parent.test/', 'sekret-token', fetchImpl as any);
}

describe('HttpParentLinkClient: trust boundary', () => {
  it.each([
    ['unparseable graceUntil', { currentPeriodEnd: '2026-12-01T00:00:00Z', graceUntil: 'y' }],
    ['missing graceUntil', { currentPeriodEnd: '2026-12-01T00:00:00Z' }],
    [
      'graceUntil without a zone',
      { currentPeriodEnd: '2026-12-01T00:00:00Z', graceUntil: '2026-12-08T00:00:00' },
    ],
    [
      'impossible calendar date',
      { currentPeriodEnd: '2026-12-01T00:00:00Z', graceUntil: '2027-02-31T00:00:00Z' },
    ],
    ['year-only graceUntil', { currentPeriodEnd: '2026-12-01T00:00:00Z', graceUntil: '1' }],
    ['numeric currentPeriodEnd', { currentPeriodEnd: '0', graceUntil: '2026-12-08T00:00:00Z' }],
    [
      'graceUntil before currentPeriodEnd',
      { currentPeriodEnd: '2026-12-08T00:00:00Z', graceUntil: '2026-12-01T00:00:00Z' },
    ],
  ])('an active verdict with %s is not stored as a verdict', async (_n, dates) => {
    const f = jest.fn(async () =>
      json(200, { status: 'active', modules: [], limits: {}, ...dates })
    );
    // "Cannot tell" about this one restaurant, never an outage: an outage error ends the sweep.
    const rejected = await clientWith(f)
      .checkLicence('c1')
      .catch((x) => x);
    expect(rejected).toBeInstanceOf(ParentLicenceUnknownError);
    expect(rejected).not.toBeInstanceOf(ParentUnavailableError);
  });

  it('an active verdict without currentPeriodEnd is accepted (null = VALID downstream)', async () => {
    const f = jest.fn(async () =>
      json(200, { status: 'active', modules: [], limits: {}, graceUntil: '2026-12-08T00:00:00Z' })
    );
    expect(await clientWith(f).checkLicence('c1')).toMatchObject({
      status: 'active',
      currentPeriodEnd: null,
    });
  });

  it('never repeats the service token from the parent error code either', async () => {
    const f = jest.fn(async () => json(403, { code: 'bad_sekret-token_code', message: 'x' }));
    const e: any = await clientWith(f)
      .getClient('c')
      .catch((x) => x);
    expect(e).toBeInstanceOf(ParentRequestError);
    expect(e.code).not.toContain('sekret-token');
    expect(e.code).toContain('[redacted]');
  });

  it('never repeats the service token from a parent error message', async () => {
    const f = jest.fn(async () =>
      json(403, { code: 'forbidden', message: 'bad token sekret-token for you' })
    );
    const e: any = await clientWith(f)
      .getClient('c')
      .catch((x) => x);
    expect(e).toBeInstanceOf(ParentRequestError);
    expect(e.message).not.toContain('sekret-token');
  });
});

describe('HttpParentLinkClient', () => {
  it('sends the bearer token and reads the change feed from a cursor', async () => {
    const fetchImpl = jest.fn(async () =>
      json(200, {
        changes: [{ seq: 4, kind: 'created', clientId: 'c', subscriptionId: 's' }],
        nextSince: 4,
      })
    );
    const out = await clientWith(fetchImpl).changes(3);

    expect(out.nextSince).toBe(4);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://parent.test/v1/products/pos/changes?since=3&limit=200');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sekret-token');
  });

  it('a verdict carrying expiry_mode is read without it: the cloud does not act on that field', async () => {
    const f = jest.fn(async () =>
      json(200, {
        status: 'expired',
        subscriptionStatus: 'active',
        expiry_mode: 'hard_lock',
        modules: [],
        limits: {},
      })
    );
    const verdict = await clientWith(f).checkLicence('c1');
    expect(verdict.status).toBe('expired');
    expect(JSON.stringify(verdict)).not.toContain('hard_lock');
  });

  it('maps a licence verdict and refuses to treat the parent\'s own "error" as an answer', async () => {
    const ok = jest.fn(async () =>
      json(200, {
        status: 'active',
        subscriptionStatus: 'active',
        modules: ['orders'],
        limits: { a: 1 },
        currentPeriodEnd: '2026-12-01T00:00:00.000Z',
        graceUntil: '2026-12-08T00:00:00.000Z',
      })
    );
    expect(await clientWith(ok).checkLicence('c1')).toMatchObject({
      status: 'active',
      modules: ['orders'],
    });
    expect((ok.mock.calls[0] as any)[1].body).toBe(JSON.stringify({ clientId: 'c1' }));

    const err = jest.fn(async () => json(200, { status: 'error', code: 'db_down' }));
    // Its own class: the parent ANSWERED that it cannot tell, which is not an outage and must
    // not stop a feed or a sweep (see ParentSyncService).
    const rejected = await clientWith(err)
      .checkLicence('c1')
      .catch((e) => e);
    expect(rejected).toBeInstanceOf(ParentLicenceUnknownError);
    expect(rejected).not.toBeInstanceOf(ParentUnavailableError);
  });

  it('network failures, timeouts and 5xx become ParentUnavailableError - never a result', async () => {
    await expect(
      clientWith(
        jest.fn(async () => {
          throw new TypeError('fetch failed');
        })
      ).changes(0)
    ).rejects.toBeInstanceOf(ParentUnavailableError);
    await expect(
      clientWith(jest.fn(async () => json(503, { code: 'x', message: 'y' }))).getClient('c')
    ).rejects.toBeInstanceOf(ParentUnavailableError);
    // An unparseable or unknown-shaped answer is not a success either.
    await expect(
      clientWith(jest.fn(async () => new Response('<html>proxy</html>', { status: 200 }))).changes(
        0
      )
    ).rejects.toBeInstanceOf(ParentUnavailableError);
    await expect(clientWith(jest.fn(async () => json(302, {}))).changes(0)).rejects.toBeInstanceOf(
      ParentUnavailableError
    );
  });

  it('never follows a redirect, so the token cannot reach another address', async () => {
    const redirecting = jest.fn(
      async () =>
        new Response(null, { status: 307, headers: { location: 'https://evil.example/steal' } })
    );
    for (const call of [
      () => clientWith(redirecting).changes(0),
      () => clientWith(redirecting).checkLicence('c1'),
      () => clientWith(redirecting).getClient('c1'),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(ParentUnavailableError);
    }
    // Every request told fetch not to follow, and nothing was sent to the Location address.
    expect(redirecting.mock.calls.length).toBe(3);
    for (const c of redirecting.mock.calls as any[]) {
      expect(c[1].redirect).toBe('manual');
      expect(String(c[0])).not.toContain('evil.example');
    }
  });

  it('a 4xx with {code,message} becomes a typed ParentRequestError', async () => {
    const e = await clientWith(
      jest.fn(async () => json(404, { code: 'client_not_found', message: 'Nema klijenta' }))
    )
      .getClient('c')
      .catch((x) => x);
    expect(e).toBeInstanceOf(ParentRequestError);
    expect(e).toMatchObject({ code: 'client_not_found', status: 404 });
  });

  it("claimOwnerInvite surfaces the parent's 409 codes", async () => {
    const e = await clientWith(
      jest.fn(async () => json(409, { code: 'invite_locked', message: 'Zaključano' }))
    )
      .claimOwnerInvite('sub', { code: 'ABC', email: 'a@b.rs' })
      .catch((x) => x);
    expect(e).toMatchObject({ code: 'invite_locked', status: 409 });
  });

  it('never puts the service token into an error message', async () => {
    const e = await clientWith(
      jest.fn(async () => {
        throw new Error('connect ECONNREFUSED with sekret-token');
      })
    )
      .changes(0)
      .catch((x) => x);
    expect(String(e.message)).not.toContain('sekret-token');
  });
});
