import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LicenceDeadline } from '@/components/licence/LicenceDeadline';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2030-06-15T10:00:00.000Z');
const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();
const st = (o: Record<string, unknown>) =>
  ({
    modules: [],
    limits: {},
    usage: {},
    graceUntil: null,
    reason: null,
    ...o,
  }) as unknown as LicenceStatus;
const text = () => screen.getByTestId('licence-deadline').textContent;

describe('LicenceDeadline', () => {
  it('VALID within 14 days: date, count and what locks, as text', () => {
    render(<LicenceDeadline status={st({ state: 'VALID', currentPeriodEnd: at(10) })} now={NOW} />);
    expect(text()).toContain('Licenca važi do: 25.06.2030. · još 10 dana');
    expect(text()).toContain('Posle isteka je zaključano: nove porudžbine');
  });

  it('VALID with a month left: date and count, no lock sentence', () => {
    render(<LicenceDeadline status={st({ state: 'VALID', currentPeriodEnd: at(30) })} now={NOW} />);
    expect(text()).toContain('još 30 dana');
    expect(text()).not.toContain('Posle isteka');
  });

  it('GRACE: days to the end of the grace period and the lock sentence', () => {
    render(
      <LicenceDeadline
        status={st({ state: 'GRACE', currentPeriodEnd: at(-2), graceUntil: at(5) })}
        now={NOW}
      />
    );
    expect(text()).toContain('Prelazni rok traje do: 20.06.2030. · još 5 dana');
    expect(text()).toContain('Posle isteka je zaključano');
  });

  it('EXPIRED: how long ago', () => {
    render(
      <LicenceDeadline
        status={st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: at(-20) })}
        now={NOW}
      />
    );
    expect(text()).toContain('Licenca je istekla: 26.05.2030. · pre 20 dana');
  });

  it('a block renders nothing', () => {
    const { container } = render(
      <LicenceDeadline status={st({ state: 'EXPIRED', reason: 'suspended' })} now={NOW} />
    );
    expect(container.textContent).toBe('');
  });
});
