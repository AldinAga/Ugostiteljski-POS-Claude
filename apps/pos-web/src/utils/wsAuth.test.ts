import { afterEach, describe, expect, it, vi } from 'vitest';
import { WS_AUTH_MODE, buildAuthMessage, buildWsUrl } from './wsAuth';

/** Re-imports the module with VITE_WS_AUTH_MODE stubbed, since WS_AUTH_MODE is read once at import. */
async function loadWithEnv(value: string | undefined): Promise<{ WS_AUTH_MODE: string }> {
  vi.resetModules();
  if (value === undefined) vi.stubEnv('VITE_WS_AUTH_MODE', '');
  else vi.stubEnv('VITE_WS_AUTH_MODE', value);
  return (await import('./wsAuth')) as { WS_AUTH_MODE: string };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('wsAuth', () => {
  describe('buildWsUrl', () => {
    it('defaults to message mode, so no build ever puts a JWT on the handshake URL', () => {
      // KdsGateway authenticates from the `auth` frame (it parks a tokenless upgrade in
      // `pending` until the frame arrives), so `message` is the safe default. Flipping this
      // back to 'query' would reintroduce the credential-in-access-log leak.
      expect(WS_AUTH_MODE).toBe('message');
      expect(buildWsUrl('ws://x/ws/kds', 'jwt-123')).toBe('ws://x/ws/kds');
    });

    it('still supports the explicit query-mode rollback lever', () => {
      // Kept ONLY so a front-end can talk to a cloud-api older than KdsGateway's
      // message-mode support, which closes a tokenless upgrade 1008 on the spot.
      expect(buildWsUrl('ws://x/ws/kds', 'jwt-123', 'query')).toBe('ws://x/ws/kds?token=jwt-123');
    });

    it('keeps the token OFF the URL in message mode, so proxy access logs never see it', () => {
      expect(buildWsUrl('ws://x/ws/kds', 'jwt-123', 'message')).toBe('ws://x/ws/kds');
    });

    it('never appends a token param when there is no token', () => {
      expect(buildWsUrl('ws://x/ws/kds', null)).toBe('ws://x/ws/kds');
      expect(buildWsUrl('ws://x/ws/kds', null, 'message')).toBe('ws://x/ws/kds');
    });

    it('url-encodes the token and preserves an existing query string', () => {
      expect(buildWsUrl('ws://x/ws/kds', 'a+b/c=', 'query')).toBe(
        'ws://x/ws/kds?token=a%2Bb%2Fc%3D'
      );
      expect(buildWsUrl('ws://x/ws/kds?v=2', 'jwt', 'query')).toBe('ws://x/ws/kds?v=2&token=jwt');
    });
  });

  describe('WS_AUTH_MODE resolution from VITE_WS_AUTH_MODE', () => {
    it('opts into query mode only on the exact literal "query"', async () => {
      expect((await loadWithEnv('query')).WS_AUTH_MODE).toBe('query');
    });

    it('fails safe to message for unset, empty or misspelled values', async () => {
      // A typo must never silently downgrade a deployment back to a leaking handshake URL.
      expect((await loadWithEnv(undefined)).WS_AUTH_MODE).toBe('message');
      expect((await loadWithEnv('QUERY')).WS_AUTH_MODE).toBe('message');
      expect((await loadWithEnv('querry')).WS_AUTH_MODE).toBe('message');
      expect((await loadWithEnv('message')).WS_AUTH_MODE).toBe('message');
    });
  });

  describe('buildAuthMessage', () => {
    it('produces the { type, payload } envelope the gateway protocol already uses', () => {
      expect(JSON.parse(buildAuthMessage('jwt-123'))).toEqual({
        type: 'auth',
        payload: { token: 'jwt-123' },
      });
    });
  });
});
