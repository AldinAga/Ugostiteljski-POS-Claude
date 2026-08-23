import { describe, expect, it } from 'vitest';
import { WS_AUTH_MODE, buildAuthMessage, buildWsUrl } from './wsAuth';

describe('wsAuth', () => {
  describe('buildWsUrl', () => {
    it('defaults to the query-param mode that cloud-api KdsGateway currently requires', () => {
      // Changing this default without the matching KdsGateway change would break auth
      // outright — see wsAuth.ts for the server-side work the migration still needs.
      expect(WS_AUTH_MODE).toBe('query');
      expect(buildWsUrl('ws://x/ws/kds', 'jwt-123')).toBe('ws://x/ws/kds?token=jwt-123');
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

  describe('buildAuthMessage', () => {
    it('produces the { type, payload } envelope the gateway protocol already uses', () => {
      expect(JSON.parse(buildAuthMessage('jwt-123'))).toEqual({
        type: 'auth',
        payload: { token: 'jwt-123' },
      });
    });
  });
});
