import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';

afterEach(resetLicenceState);

function Screen() {
  return (
    <>
      <WriteLockNotice />
      <input aria-label="Filter" />
      <WriteLock>
        <button type="button">Sačuvaj</button>
        <input aria-label="Naziv" />
      </WriteLock>
    </>
  );
}

describe('WriteLock per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<Screen />);
    if (text) {
      expect(isOff(screen.getByRole('button', { name: 'Sačuvaj' }))).toBe(true);
      expect(isOff(screen.getByLabelText('Naziv'))).toBe(true);
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    } else {
      expect(isOff(screen.getByRole('button', { name: 'Sačuvaj' }))).toBe(false);
      expect(screen.queryByTestId('write-lock-notice')).toBeNull();
    }
    // Reading is never part of the lock.
    expect(isOff(screen.getByLabelText('Filter'))).toBe(false);
  });

  it('unlocks without a reload once a renewed status arrives', () => {
    applyLicenceState({ state: 'EXPIRED', reason: 'expired' });
    render(<Screen />);
    expect(isOff(screen.getByRole('button', { name: 'Sačuvaj' }))).toBe(true);
    act(() => applyLicenceState({ state: 'VALID' }));
    expect(isOff(screen.getByRole('button', { name: 'Sačuvaj' }))).toBe(false);
    expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });
});
