import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mutateAsync = vi.fn();
vi.mock('@/hooks', () => ({ useSetTenantModuleEnabled: () => ({ mutateAsync }) }));

import { ModuleTogglesSection } from './ModulesSection';

describe('ModuleTogglesSection', () => {
  it('shows a disabled ZAKLJUCANO button for modules the tenant may not toggle', () => {
    render(<ModuleTogglesSection copy={{ intro: 'x', errorFallback: 'y' }} />);
    const row = screen.getByTestId('module-audit');
    const btn = row.querySelector('button')!;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('ZAKLJUČANO');
    expect(row.textContent).toContain('lokalno isključivanje nije dozvoljeno');
    expect(screen.getByTestId('module-orders').textContent).toContain('Zavisi od: Meni i katalog');
  });

  it('shows real state from the PATCH response only after a change', async () => {
    mutateAsync.mockResolvedValue({
      enabled: false,
      setByActorType: 'tenant_admin',
      setAt: '2026-12-08T10:00:00Z',
      reason: 'admin-web',
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ModuleTogglesSection copy={{ intro: 'x', errorFallback: 'y' }} />);
    expect(screen.getByTestId('module-inventory').textContent).toContain('nepoznato');
    fireEvent.click(screen.getByLabelText('Isključi modul Zalihe'));
    await waitFor(() =>
      expect(screen.getByTestId('module-inventory').textContent).toContain('ISKLJUČEN')
    );
    expect(screen.getByTestId('module-inventory').textContent).toContain('Vlasnik lokala');
  });
});
