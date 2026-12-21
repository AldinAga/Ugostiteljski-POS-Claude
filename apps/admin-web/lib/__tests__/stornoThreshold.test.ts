import { describe, it, expect } from 'vitest';
import {
  MAX_THRESHOLD_MINOR,
  STORNO_THRESHOLD_MANAGE_KEYS,
  describeStornoError,
  formatDinars,
  parseDinarsToMinor,
  thresholdStatus,
} from '../stornoThreshold';
import type { StornoThreshold } from '@/types/storno';

const ok = (input: string) => {
  const r = parseDinarsToMinor(input);
  return r.ok ? r.minor : r;
};

describe('parseDinarsToMinor', () => {
  it.each([
    ['0', 0],
    ['1500', 150000],
    ['1.500', 150000],
    ['1.500,50', 150050],
    ['1500,5', 150050],
    ['1 500,00', 150000],
    ['1500.50', 150050],
    ['0,01', 1],
    ['21474836,47', MAX_THRESHOLD_MINOR],
  ])('%s -> %i', (input, minor) => expect(ok(input)).toBe(minor));

  it.each([
    '',
    '   ',
    '-5',
    'abc',
    '12,3,4',
    '1,234',
    '1.5.0',
    '1,5x',
    ',5',
    '21474836,48',
    '99999999999999999999',
  ])('rejects %j', (input) => expect(parseDinarsToMinor(input).ok).toBe(false));

  it('boundary: 2147483648 minor is refused', () => {
    expect(parseDinarsToMinor('21474836,48').ok).toBe(false);
  });
});

describe('formatDinars / thresholdStatus / describeStornoError', () => {
  const base: StornoThreshold = {
    locationId: 'l',
    thresholdMinor: 150000,
    version: 2,
    appliedVersion: null,
    appliedThresholdMinor: null,
    appliedAt: null,
    updatedAt: null,
    updatedBy: null,
  };
  it('formats with din.', () => expect(formatDinars(150000)).toBe('1.500,00 din.'));
  it('version 0 is default, not applied', () =>
    expect(thresholdStatus({ ...base, version: 0 })).toBe('default'));
  it('null appliedVersion is pending', () => expect(thresholdStatus(base)).toBe('pending'));
  it('older appliedVersion is pending', () =>
    expect(thresholdStatus({ ...base, appliedVersion: 1 })).toBe('pending'));
  it('equal appliedVersion is applied', () =>
    expect(thresholdStatus({ ...base, appliedVersion: 2 })).toBe('applied'));
  it('fiscalization-module-off 403 is explained', () =>
    expect(
      describeStornoError({ status: 403, message: "Module 'fiscalization' is disabled" })
    ).toMatch(/Modul „fiskalizacija“/));
  it.each([
    "Module 'fiscalization' is not entitled for this tenant",
    "Module 'fiscalization' requires dependency 'x', which is not entitled for this tenant",
    "Module 'fiscalization' is disabled for this location",
  ])('real cloud guard message %s is the module-off text', (message) =>
    expect(describeStornoError({ status: 403, message })).toMatch(/nije uključen/)
  );
  it('plain 403 names settings.manage', () =>
    expect(describeStornoError({ status: 403, message: 'Forbidden' })).toMatch(/settings\.manage/));
  it('another module 403 is a permission message, not the fiscalization one', () =>
    expect(describeStornoError({ status: 403, message: "Module 'kds' is disabled" })).toMatch(
      /ovlašćenje/
    ));
  it('404 foreign location', () =>
    expect(describeStornoError({ status: 404, message: 'Not Found' })).toMatch(/Lokacija nije/));
  it('400 ignores the English server text', () =>
    expect(describeStornoError({ status: 400, message: 'xyz-english' })).not.toMatch(/xyz/));
  it('only settings.manage may save', () =>
    expect(STORNO_THRESHOLD_MANAGE_KEYS).toEqual(['settings.manage']));
  it('plain 403 is a permission message', () =>
    expect(describeStornoError({ status: 403, message: 'Forbidden' })).toMatch(/ovlašćenje/));
  it('network error', () => expect(describeStornoError(new TypeError('x'))).toMatch(/veze/));
});
