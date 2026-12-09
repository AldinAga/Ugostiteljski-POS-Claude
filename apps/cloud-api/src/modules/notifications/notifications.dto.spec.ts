import { validate } from 'class-validator';
import {
  CreateWebhookEndpointDto,
  UpdateWebhookEndpointDto,
  isPublicWebhookUrl,
} from './notifications.dto';

describe('webhook endpoint url validation (SSRF)', () => {
  it.each([
    'https://127.0.0.1/h',
    'https://10.0.0.5/h',
    'https://172.20.1.1/h',
    'https://192.168.1.10/h',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/h',
    'https://[fd12::1]/h',
    'https://[fe80::1]/h',
    'https://localhost/h',
    'https://db.internal/h',
    'https://intranet/h',
    'http://hooks.example.com/h',
  ])('rejects %s', (url) => {
    expect(isPublicWebhookUrl(url)).toBe(false);
  });

  it.each(['https://hooks.example.com/pos', 'https://93.184.216.34/h', 'https://172.32.0.1/h'])(
    'accepts %s',
    (url) => {
      expect(isPublicWebhookUrl(url)).toBe(true);
    }
  );

  it('is enforced on create and update DTOs', async () => {
    const c = Object.assign(new CreateWebhookEndpointDto(), { url: 'https://169.254.169.254/x' });
    expect((await validate(c)).some((e) => e.property === 'url')).toBe(true);
    const u = Object.assign(new UpdateWebhookEndpointDto(), { url: 'https://localhost/x' });
    expect((await validate(u)).some((e) => e.property === 'url')).toBe(true);
    const ok = Object.assign(new CreateWebhookEndpointDto(), {
      url: 'https://hooks.example.com/x',
    });
    expect(await validate(ok)).toHaveLength(0);
  });
});
