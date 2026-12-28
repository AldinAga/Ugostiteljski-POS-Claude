import { describe, expect, it } from 'vitest';
import { pushPrefsAvailable } from './pushAvailability';

describe('pushPrefsAvailable', () => {
  it('web nema push, ni sa uključenim flagom', () => {
    expect(pushPrefsAvailable('web', true)).toBe(false);
    expect(pushPrefsAvailable('web', false)).toBe(false);
  });
  it('android i ios uz flag imaju push', () => {
    expect(pushPrefsAvailable('android', true)).toBe(true);
    expect(pushPrefsAvailable('ios', true)).toBe(true);
  });
  it('isključen flag sakriva push i na nativnim platformama', () => {
    expect(pushPrefsAvailable('android', false)).toBe(false);
    expect(pushPrefsAvailable('ios', false)).toBe(false);
  });
});
