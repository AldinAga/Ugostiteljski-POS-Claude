import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

const modulesQuery = vi.fn();
const licenceQuery = vi.fn();
vi.mock('@/hooks/useModules', () => ({ useModules: () => modulesQuery() }));
vi.mock('@/hooks/useLicenceStatus', () => ({ useLicenceStatus: () => licenceQuery() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const support = { v: '' };
vi.mock('@/lib/env', () => ({ getSupportContact: () => support.v }));
let perms: string[] = ['tenancy.modules.manage'];
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { permissions: perms } }),
}));

import SubscriptionPage from '../licence/SubscriptionPage';

const mod = (over: object) => ({
  key: 'k',
  name: 'Modul',
  effectiveState: true,
  effectiveReason: null,
  ...over,
});
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const licence = (over: object = {}) => ({
  state: 'VALID',
  currentPeriodEnd: inDays(60),
  graceUntil: null,
  modules: [],
  limits: { locations: 5, devices: null, sms: 200, brand_new: 3 },
  usage: { locations: 3, devices: 9, users: 2 },
  ...over,
});
const ok = (data: unknown) => ({ isLoading: false, isError: false, data });

beforeEach(() => {
  perms = ['tenancy.modules.manage'];
  modulesQuery.mockReturnValue(ok({ data: [mod({ key: 'a', name: 'Zalihe' })] }));
  licenceQuery.mockReturnValue(ok(licence()));
});

describe('SubscriptionPage', () => {
  it('shows usage with progressbar values, unlimited and unknown', () => {
    render(<SubscriptionPage />);
    const bar = screen.getByRole('progressbar', { name: 'Lokacije' });
    expect(bar.getAttribute('aria-valuenow')).toBe('3');
    expect(bar.getAttribute('aria-valuemax')).toBe('5');
    expect(screen.getByText('3 od 5')).toBeTruthy();
    expect(screen.getByText('bez ograničenja')).toBeTruthy(); // devices: null limit
    expect(screen.getByText('SMS poruke')).toBeTruthy(); // known key mapped
    expect(screen.getByText('Limit: 200')).toBeTruthy(); // no usage field: limit only
    expect(screen.getByText('brand_new')).toBeTruthy(); // unknown key shown raw
    expect(screen.queryByText('Korisnici')).toBeNull(); // not in limits, no row
    expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  });

  it('shows expiry date and warning banner within 7 days', () => {
    licenceQuery.mockReturnValue(ok(licence({ currentPeriodEnd: inDays(3) })));
    render(<SubscriptionPage />);
    expect(
      screen.getByText(/Licenca ističe za 3 dana, \d\d\.\d\d\.\d{4}\. Obnovite je na vreme\./)
    ).toBeTruthy();
    expect(screen.getByText(/Licenca važi do:/)).toBeTruthy();
  });

  it('flags usage above the limit in text', () => {
    licenceQuery.mockReturnValue(ok(licence({ usage: { locations: 7, devices: 1, users: 1 } })));
    render(<SubscriptionPage />);
    expect(screen.getByText(/7 od 5 \(prekoračeno\)/)).toBeTruthy();
    expect(
      screen.getByRole('progressbar', { name: 'Lokacije' }).getAttribute('aria-valuenow')
    ).toBe('5');
  });

  it('endpoint 404: same honest message', () => {
    licenceQuery.mockReturnValue({ isLoading: false, isError: true, error: { status: 404 } });
    render(<SubscriptionPage />);
    expect(screen.getByText(/Podaci o limitima i isteku trenutno nisu dostupni/)).toBeTruthy();
  });

  it('licence 500 is an alert with retry', () => {
    const refetch = vi.fn();
    licenceQuery.mockReturnValue({
      isLoading: false,
      isError: true,
      error: { status: 500 },
      refetch,
    });
    render(<SubscriptionPage />);
    expect(screen.getByRole('alert').textContent).toContain('Ne možemo da proverimo licencu');
    expect(screen.getByRole('alert').textContent).not.toContain('istekla');
    fireEvent.click(
      within(screen.getByRole('alert')).getByRole('button', { name: 'Pokušaj ponovo' })
    );
    expect(refetch).toHaveBeenCalled();
  });

  it('disabled module explains itself and links to settings', () => {
    modulesQuery.mockReturnValue(
      ok({
        data: [
          mod({
            key: 'x',
            name: 'Dostava',
            effectiveState: false,
            effectiveReason: 'disabled_by_tenant',
          }),
          mod({
            key: 'y',
            name: 'Nabava',
            effectiveState: false,
            effectiveReason: 'not_in_licence',
          }),
        ],
      })
    );
    render(<SubscriptionPage />);
    expect(screen.getByText(/Isključeno u podešavanjima/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Podešavanjima/ }).getAttribute('href')).toBe(
      '/settings'
    );
    expect(screen.getByText(/Nije u vašoj licenci/)).toBeTruthy();
    expect(screen.getByText(/Obratite se vlasniku licence/)).toBeTruthy();
    expect(screen.getAllByText('Isključen')).toHaveLength(2);
  });

  it('modules load error is an alert, not "no modules"', () => {
    const refetch = vi.fn();
    modulesQuery.mockReturnValue({ isLoading: false, isError: true, data: undefined, refetch });
    render(<SubscriptionPage />);
    fireEvent.click(
      within(screen.getByRole('alert')).getByRole('button', { name: 'Pokušaj ponovo' })
    );
    expect(refetch).toHaveBeenCalled();
    expect(screen.queryByText(/nema modula/)).toBeNull();
  });

  it('a 402 on the module list shows the licence text and no retry that cannot succeed', () => {
    const refetch = vi.fn();
    modulesQuery.mockReturnValue({
      isLoading: false,
      isError: true,
      data: undefined,
      refetch,
      error: Object.assign(new Error('Licenca je istekla. Ova radnja nije dostupna.'), {
        status: 402,
      }),
    });
    render(<SubscriptionPage />);
    const alert = screen.getByText(/Licenca je istekla\. Ova radnja nije dostupna\./);
    expect(alert).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pokušaj ponovo' })).toBeNull();
  });

  it('without the permission shows a message instead of data', () => {
    perms = [];
    render(<SubscriptionPage />);
    expect(screen.getByText(/samo vlasnik lokala/)).toBeTruthy();
    expect(screen.queryByText('Zalihe')).toBeNull();
  });

  describe('Kontakt podrška', () => {
    beforeEach(() => {
      modulesQuery.mockReturnValue({ isLoading: false, isError: false, data: { data: [] } });
      licenceQuery.mockReturnValue({ isLoading: false, isError: false, data: licence() });
    });
    it('is hidden when no contact is configured', () => {
      support.v = '';
      render(<SubscriptionPage />);
      expect(screen.queryByText('Kontakt podrška')).toBeNull();
    });
    it('links to the configured contact', () => {
      support.v = 'pomoc@primer.rs';
      render(<SubscriptionPage />);
      expect(screen.getByText('Kontakt podrška').getAttribute('href')).toBe(
        'mailto:pomoc@primer.rs'
      );
    });
  });
});
