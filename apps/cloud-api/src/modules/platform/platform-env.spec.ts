import { PlatformService } from './platform.service';
import { TurnstileService } from './turnstile.service';

/**
 * Turnstile keys and the login background moved from tables edited in POS's old central admin
 * to the environment. These pin the two public reads admin-web's login screen depends on.
 */
describe('login-screen configuration from the environment', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  describe('PlatformService.getLoginBackground', () => {
    it('returns the empty default when LOGIN_BACKGROUND_URL is unset (admin-web shows its own photo)', async () => {
      delete process.env.LOGIN_BACKGROUND_URL;
      const view = await new PlatformService().getLoginBackground();
      expect(view.mode).toBe('image');
      expect(view.images).toEqual([]);
    });

    it('serves one URL as a single image', async () => {
      process.env.LOGIN_BACKGROUND_URL = 'https://cdn.example.test/a.jpg';
      const view = await new PlatformService().getLoginBackground();
      expect(view).toMatchObject({ mode: 'image', images: ['https://cdn.example.test/a.jpg'] });
    });

    it('serves several comma-separated URLs as a slideshow', async () => {
      process.env.LOGIN_BACKGROUND_URL = ' https://x.test/1.jpg , https://x.test/2.jpg ,';
      const view = await new PlatformService().getLoginBackground();
      expect(view).toMatchObject({
        mode: 'slideshow',
        images: ['https://x.test/1.jpg', 'https://x.test/2.jpg'],
      });
    });
  });

  describe('TurnstileService', () => {
    beforeEach(() => {
      // Point the kill switch at a path that cannot exist so the host's cwd never decides.
      process.env.TURNSTILE_DISABLE_FILE = '/nonexistent/turnstile-kill-switch';
    });

    it('is enabled with the site key only when both TURNSTILE_SITE_KEY and TURNSTILE_SECRET are set', async () => {
      process.env.TURNSTILE_SITE_KEY = 'site-key';
      process.env.TURNSTILE_SECRET = 'secret';
      await expect(new TurnstileService().getPublicConfig()).resolves.toEqual({
        enabled: true,
        siteKey: 'site-key',
      });
    });

    it('stays disabled with a site key but no secret, and never reports a token as verified', async () => {
      process.env.TURNSTILE_SITE_KEY = 'site-key';
      delete process.env.TURNSTILE_SECRET;
      const service = new TurnstileService();
      await expect(service.getPublicConfig()).resolves.toEqual({ enabled: false, siteKey: null });
      await expect(service.verify('any-token', undefined)).resolves.toBe(false);
    });

    it('sends the env secret to siteverify and trusts only an explicit success', async () => {
      process.env.TURNSTILE_SITE_KEY = 'site-key';
      process.env.TURNSTILE_SECRET = 'the-secret';
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
      try {
        await expect(new TurnstileService().verify('tok', '1.2.3.4')).resolves.toBe(true);
        const body = fetchMock.mock.calls[0][1]!.body as URLSearchParams;
        expect(body.get('secret')).toBe('the-secret');
        expect(body.get('response')).toBe('tok');
      } finally {
        fetchMock.mockRestore();
      }
    });
  });
});
