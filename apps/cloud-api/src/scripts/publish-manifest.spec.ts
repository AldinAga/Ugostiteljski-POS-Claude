import { buildPosManifest } from '@pos/module-registry';
import { publishManifest } from './publish-manifest';

const ENV = {
  CENTRAL_ADMIN_URL: 'https://central.example.test/',
  CENTRAL_ADMIN_PUBLISHER_TOKEN: 'pk_secret_token_value',
};

function response(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function harness(fetchImpl: jest.Mock, env: Record<string, string | undefined> = ENV) {
  const lines: string[] = [];
  const log = (m: string) => lines.push(m);
  return {
    lines,
    run: () => publishManifest({ env, fetchFn: fetchImpl as any, version: '0.0.7', log }),
  };
}

describe('publishManifest', () => {
  it('POSTs the exact manifest JSON with the publisher bearer token and exits 0', async () => {
    const fetchFn = jest.fn().mockResolvedValue(response(201, {}));
    const h = harness(fetchFn);
    expect(await h.run()).toBe(0);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://central.example.test/v1/products/pos/manifests');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer pk_secret_token_value');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual(JSON.parse(JSON.stringify(buildPosManifest('0.0.7'))));
  });

  it.each(['manifest_version_exists', 'manifest_version_not_newer'])(
    'reports 409 %s honestly as already published and exits 0',
    async (code) => {
      const fetchFn = jest.fn().mockResolvedValue(response(409, { error: code }));
      const h = harness(fetchFn);
      expect(await h.run()).toBe(0);
      expect(h.lines.join('\n')).toContain('već objavljeno');
    }
  );

  it('fails (non-zero) on any other 409 code', async () => {
    const fetchFn = jest.fn().mockResolvedValue(response(409, { error: 'something_else' }));
    const h = harness(fetchFn);
    expect(await h.run()).not.toBe(0);
    expect(h.lines.join('\n')).not.toContain('već objavljeno');
  });

  it.each([400, 401, 403, 500])(
    'fails (non-zero) on HTTP %i without claiming success',
    async (status) => {
      const fetchFn = jest.fn().mockResolvedValue(response(status, { error: 'nope' }));
      const h = harness(fetchFn);
      expect(await h.run()).not.toBe(0);
      // "Neuspešno" contains "uspešno", so assert the failure marker rather than the absence of it.
      expect(h.lines.join('\n')).toContain('Neuspešno');
      expect(h.lines.join('\n')).not.toMatch(/je objavljen|već objavljeno/i);
    }
  );

  it('fails (non-zero) when the network call throws', async () => {
    const fetchFn = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const h = harness(fetchFn);
    expect(await h.run()).not.toBe(0);
    expect(h.lines.join('\n')).toContain('ECONNREFUSED');
  });

  it('fails without calling the network when configuration is missing', async () => {
    const fetchFn = jest.fn();
    const h = harness(fetchFn, { CENTRAL_ADMIN_URL: ENV.CENTRAL_ADMIN_URL });
    expect(await h.run()).not.toBe(0);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never logs the token', async () => {
    for (const res of [
      response(201, {}),
      response(401, { error: 'bad' }),
      response(409, { error: 'manifest_version_exists' }),
    ]) {
      const h = harness(jest.fn().mockResolvedValue(res));
      await h.run();
      expect(h.lines.join('\n')).not.toContain('pk_secret_token_value');
    }
    const h = harness(jest.fn().mockRejectedValue(new Error('boom pk_secret_token_value')));
    await h.run();
    expect(h.lines.join('\n')).not.toContain('pk_secret_token_value');
  });
});
