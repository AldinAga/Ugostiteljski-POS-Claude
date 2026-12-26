import { afterEach, describe, expect, it } from 'vitest';
import { assertWritable } from '@/lib/licenceLock';
import { modifierErrorMessage } from '@/lib/modifiers';
import { WRITE_STATES, applyLicenceState, resetLicenceState } from './licenceStates';

afterEach(resetLicenceState);

// ModifiersPanel and the catalog page show this text after a refused write.
describe('modifierErrorMessage on a licence refusal', () => {
  it.each(WRITE_STATES.filter((s) => s.text))(
    '$name keeps the licence text',
    ({ status, text }) => {
      applyLicenceState(status);
      let err: unknown;
      try {
        assertWritable('/modifier-groups');
      } catch (e) {
        err = e;
      }
      expect(modifierErrorMessage(err, 'Čuvanje nije uspelo.')).toMatch(text!);
    }
  );

  it('still maps other statuses', () => {
    expect(modifierErrorMessage({ status: 403 })).toMatch(/ovlašćenje/);
  });
});
