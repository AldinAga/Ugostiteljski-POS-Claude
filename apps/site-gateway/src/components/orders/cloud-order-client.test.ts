import { describe, expect, it, vi } from 'vitest';
import {
  CloudOrderRefusedError,
  CloudUnreachableError,
  HttpCloudOrderClient,
  UnconfiguredCloudOrderClient,
} from './cloud-order-client.js';

function client(fetchImpl: typeof fetch) {
  return new HttpCloudOrderClient({
    baseUrl: 'https://cloud.test/api/v1',
    deviceId: 'dev-1',
    credential: 'secret',
    gatewayId: 'site-1',
    timeoutMs: 1000,
    fetchImpl,
  });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('HttpCloudOrderClient', () => {
  it('claims over the device channel: POST /sync/orders/:id/adopt with the device credential', async () => {
    const fetchImpl = vi.fn(async () => json(200, { id: 'o-1', status: 'sent' }));
    const snapshot = await client(fetchImpl as unknown as typeof fetch).adopt('o-1');

    expect(snapshot).toMatchObject({ id: 'o-1' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/sync/orders/o-1/adopt');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ 'X-Device-ID': 'dev-1', 'X-Device-Credential': 'secret' });
  });

  it('reads without claiming: GET /sync/orders/:id/snapshot', async () => {
    const fetchImpl = vi.fn(async () => json(200, { id: 'o-1', status: 'closed' }));
    await client(fetchImpl as unknown as typeof fetch).snapshot('o-1');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cloud.test/api/v1/sync/orders/o-1/snapshot');
    expect(init.method).toBe('GET');
  });

  it('maps 404/409 to a refusal carrying the cloud code', async () => {
    const fetchImpl = vi.fn(async () =>
      json(409, { message: 'Narudžbu je već preuzela druga kasa', code: 'ORDER_ADOPTED_ELSEWHERE' })
    );
    const error = await client(fetchImpl as unknown as typeof fetch)
      .adopt('o-1')
      .catch((e) => e);
    expect(error).toBeInstanceOf(CloudOrderRefusedError);
    expect(error).toMatchObject({ status: 409, code: 'ORDER_ADOPTED_ELSEWHERE' });
  });

  it.each([
    ['a network failure', async () => Promise.reject(new TypeError('fetch failed'))],
    ['a 5xx', async () => json(502, {})],
    ['a 401 (credential)', async () => json(401, {})],
  ])('treats %s as unreachable (nothing decided)', async (_label, impl) => {
    const error = await client(vi.fn(impl) as unknown as typeof fetch)
      .adopt('o-1')
      .catch((e) => e);
    expect(error).toBeInstanceOf(CloudUnreachableError);
  });

  it('an unpaired gateway cannot ask at all', async () => {
    await expect(new UnconfiguredCloudOrderClient().adopt()).rejects.toBeInstanceOf(
      CloudUnreachableError
    );
  });
});
