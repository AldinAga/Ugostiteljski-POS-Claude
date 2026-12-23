import { describe, expect, it } from 'vitest';
import { outcomeFromError } from './fiscalFlow';

/**
 * Refund, copy and advance report a refused request with `outcomeFromError`. A licence lock (423
 * `{ error: 'Locked' }`) used to surface as "Nije izdato: Locked", the gateway's technical label.
 */
function locked(data: Record<string, unknown>) {
  return Object.assign(new Error('423'), {
    isAxiosError: true,
    response: { status: 423, data: { error: 'Locked', ...data } },
  });
}

describe('outcomeFromError with a licence lock', () => {
  it.each([
    ['a plain expiry', true, 'Licenca je istekla', 'otkazana'],
    ['a cancelled subscription', false, 'pretplata je otkazana', 'istekla'],
  ])('%s says why, never the technical label', (_n, plainExpiry, shown, hidden) => {
    const outcome = outcomeFromError(
      locked({ reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry }),
      'required',
      'refund'
    );
    expect(outcome.kind).toBe('not-issued');
    expect(outcome.message).toContain(shown);
    expect(outcome.message).not.toContain(hidden);
    expect(outcome.message).not.toContain('Locked');
    expect(outcome.blocked).toBe(false); // a refund never blocks
  });

  it('an advance under required mode blocks, and still says why', () => {
    const outcome = outcomeFromError(
      locked({
        reasonCode: 'ENTITLEMENT_EXPIRED',
        plainExpiry: true,
        requestedAction: 'create_fiscal',
      }),
      'required',
      'advance'
    );
    expect(outcome.kind).toBe('blocked');
    expect(outcome.message).toContain('Licenca je istekla');
  });

  it('an advance the lock refused BEFORE the fiscal service ran stays unknown (its key is kept)', () => {
    const outcome = outcomeFromError(
      locked({ reasonCode: 'ENTITLEMENT_SUSPENDED', requestedAction: 'close_order' }),
      'required',
      'advance'
    );
    expect(outcome.kind).toBe('unknown');
    expect(outcome.message).toContain('ne znamo da li je fiskalni račun već izdat');
  });

  it('a body without requestedAction (an older gateway) is treated as refused before the check', () => {
    const outcome = outcomeFromError(
      locked({ reasonCode: 'ENTITLEMENT_SUSPENDED' }),
      'optional',
      'advance'
    );
    expect(outcome.kind).toBe('unknown');
  });

  it('a 423 that is not the licence lock keeps the gateway reason', () => {
    const error = Object.assign(new Error('423'), {
      isAxiosError: true,
      response: { status: 423, data: { error: 'Nešto drugo', code: 'OTHER' } },
    });
    expect(outcomeFromError(error, 'optional', 'copy').message).toBe('Nije izdato: Nešto drugo');
  });
});
