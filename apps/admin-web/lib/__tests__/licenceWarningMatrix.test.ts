import { describe, expect, it } from 'vitest';
import { bannerFor, dayWord, formatDate } from '../licence';
import type { LicenceStatus } from '@/types/licence';

// The owner sees (a) the status, (b) the expiry date, (c) the grace end date and (d) a warning at
// 14, 7 and 1 day before the end. Every row below is a fixed clock and an exact text. The strip is
// rendered by LicenceBanner inside DashboardShell (every dashboard screen) and the same bannerFor
// text is the first line of the licence card on /pretplata.

const NOW = new Date('2030-06-15T10:00:00Z');
const H = 3_600_000;
const at = (hours: number) => new Date(NOW.getTime() + hours * H).toISOString();
const valid = (end: string | null): LicenceStatus => ({
  state: 'VALID',
  currentPeriodEnd: end,
  graceUntil: null,
  modules: [],
  limits: {},
  usage: { locations: 0, devices: 0, users: 0 },
});

type Row = {
  name: string;
  end: string | null;
  text: string | null;
  tone?: 'info' | 'warn' | 'danger';
  level?: string;
  dismissible?: boolean;
};

const ROWS: Row[] = [
  { name: '15 dana: nema upozorenja', end: at(15 * 24), text: null },
  {
    name: '14 dana',
    end: at(14 * 24),
    text: 'Licenca ističe za 14 dana, 29.06.2030. Obnovite je na vreme.',
    tone: 'info',
    level: 'd14',
    dismissible: true,
  },
  {
    name: '8 dana',
    end: at(8 * 24),
    text: 'Licenca ističe za 8 dana, 23.06.2030. Obnovite je na vreme.',
    tone: 'info',
    level: 'd14',
    dismissible: true,
  },
  {
    name: '7 dana',
    end: at(7 * 24),
    text: 'Licenca ističe za 7 dana, 22.06.2030. Obnovite je na vreme.',
    tone: 'warn',
    level: 'd7',
    dismissible: true,
  },
  {
    name: '2 dana',
    end: at(2 * 24),
    text: 'Licenca ističe za 2 dana, 17.06.2030. Obnovite je na vreme.',
    tone: 'warn',
    level: 'd7',
    dismissible: true,
  },
  {
    name: '25 sati (zaokruženo na 2 dana)',
    end: at(25),
    text: 'Licenca ističe za 2 dana, 16.06.2030. Obnovite je na vreme.',
    tone: 'warn',
    level: 'd7',
    dismissible: true,
  },
  {
    name: '24 sata',
    end: at(24),
    text: 'Licenca ističe u roku od 24 sata, 16.06.2030. Obnovite je danas.',
    tone: 'danger',
    level: 'd1',
    dismissible: false,
  },
  {
    name: '3 sata: ne piše "sutra"',
    end: at(3),
    text: 'Licenca ističe u roku od 24 sata, 15.06.2030. Obnovite je danas.',
    tone: 'danger',
    level: 'd1',
    dismissible: false,
  },
  { name: '0: rok je tačno sada, traku ne izmišljamo', end: at(0), text: null },
  { name: 'krajnji datum nepoznat (null) nije istek', end: null, text: null },
];

describe('VALID: warning before the end', () => {
  it.each(ROWS)('$name', ({ end, text, tone, level, dismissible }) => {
    const b = bannerFor(valid(end), NOW);
    if (text === null) return expect(b).toBeNull();
    expect(b).toMatchObject({ text, tone, level, dismissible, role: 'status' });
  });

  it('plural: 2-4 and 5-14 are "dana", never "dan"', () => {
    for (let n = 2; n <= 14; n++) {
      const t = bannerFor(valid(at(n * 24)), NOW)!.text;
      expect(t, `${n}`).toContain(`za ${n} dana,`);
      expect(t).not.toMatch(/\d dan[ ,]/);
      expect(t).toContain(formatDate(at(n * 24))!);
    }
    expect(dayWord(1)).toBe('dan');
    expect(dayWord(21)).toBe('dan');
    expect(dayWord(11)).toBe('dana');
  });
});

describe('GRACE: until when', () => {
  const grace = (graceUntil: string | null): LicenceStatus => ({
    ...valid(at(-48)),
    state: 'GRACE',
    graceUntil,
  });
  it('with graceUntil names the date', () => {
    expect(bannerFor(grace(at(5 * 24)), NOW)).toMatchObject({
      text: 'Licenca je istekla, radite u prelaznom roku do 20.06.2030.',
      tone: 'warn',
      level: 'grace',
      role: 'status',
      dismissible: false,
    });
  });
  it('without graceUntil does not invent a date', () => {
    expect(bannerFor(grace(null), NOW)!.text).toBe('Licenca je istekla, radite u prelaznom roku.');
  });
});

describe('EXPIRED (real expiry)', () => {
  it('alert, not dismissible', () => {
    expect(
      bannerFor({ ...valid(at(-24)), state: 'EXPIRED', reason: 'expired' }, NOW)
    ).toMatchObject({
      text: 'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.',
      role: 'alert',
      dismissible: false,
      tone: 'danger',
    });
  });
});
