import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { httpErrorText } from '@/lib/httpErrorText';
import { clearSessionMemory } from '@/utils/sessionAuth';

afterEach(() => {
  vi.unstubAllGlobals();
  clearSessionMemory();
});

const failWith = (status: number, body: Record<string, unknown> | 'not-json') =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => {
        if (body === 'not-json') throw new Error('bad json');
        return body;
      },
    })
  );

const loadError = () =>
  apiClient.get('/x').then(
    () => {
      throw new Error('expected a rejection');
    },
    (e) => e as Error
  );

describe('load failures never show English placeholders', () => {
  it.each([
    [403, { message: 'Forbidden resource' }, 'Nemate dozvolu za ovu radnju.'],
    [403, { message: 'Request failed with status code 403' }, 'Nemate dozvolu za ovu radnju.'],
    [500, { message: 'Internal server error' }, 'Server trenutno ne odgovara'],
    [502, 'not-json', 'Server trenutno ne odgovara'],
    [404, { message: 'Not Found' }, 'Traženi podatak nije pronađen.'],
  ] as const)('%s %j', async (status, body, text) => {
    failWith(status, body as Record<string, unknown> | 'not-json');
    expect((await loadError()).message).toContain(text);
  });

  it('keeps a specific Serbian server message', async () => {
    failWith(403, { message: 'Modul nije uključen za ovaj restoran.' });
    expect((await loadError()).message).toBe('Modul nije uključen za ovaj restoran.');
  });

  it('still answers 402 with the licence text, not the placeholder', async () => {
    failWith(402, { code: 'subscription_expired', message: 'Request failed with status code 402' });
    expect((await loadError()).message).toMatch(/Licenca je istekla/);
  });
});

describe('httpErrorText', () => {
  it('maps generic or empty text per status and keeps specific text', () => {
    expect(httpErrorText(403, undefined)).toMatch(/dozvolu/);
    expect(httpErrorText(500, '')).toMatch(/Server/);
    expect(httpErrorText(400, 'Naziv je obavezan.')).toBe('Naziv je obavezan.');
    expect(httpErrorText(418, 'API Error')).toMatch(/nije uspeo/);
  });
});
