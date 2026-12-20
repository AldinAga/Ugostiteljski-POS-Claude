import { describe, expect, it } from 'vitest';
import {
  assignedGroupIds,
  diffGroupIds,
  groupRule,
  minorToInput,
  modifierErrorMessage,
  parseGroupForm,
  parsePriceDeltaMinor,
} from '../modifiers';

const base = {
  code: 'pecenost',
  name: 'Pečenost',
  minSelect: '0',
  maxSelect: '1',
  maxUnlimited: false,
  isRequired: false,
};

describe('parseGroupForm', () => {
  it('odbija min veći od max', () => {
    const r = parseGroupForm({ ...base, minSelect: '3', maxSelect: '2' });
    expect(r.ok).toBe(false);
  });
  it('prihvata min == max i šalje najviše kao broj', () => {
    expect(parseGroupForm({ ...base, minSelect: '1', maxSelect: '1' }).ok).toBe(true);
    const r = parseGroupForm({ ...base, maxSelect: '3' });
    expect(r.ok && r.value.maxSelect).toBe(3);
  });
  it('prazan i nenumerički max nisu "neograničeno": odbijaju se', () => {
    expect(parseGroupForm({ ...base, maxSelect: '' }).ok).toBe(false);
    expect(parseGroupForm({ ...base, maxSelect: 'x' }).ok).toBe(false);
  });
  it('izričito "neograničeno" šalje null, čak i sa upisanim brojem, a min se ne poredi sa njim', () => {
    const r = parseGroupForm({ ...base, minSelect: '5', maxSelect: '2', maxUnlimited: true });
    expect(r.ok && r.value.maxSelect).toBeNull();
    const empty = parseGroupForm({ ...base, maxSelect: '', maxUnlimited: true });
    expect(empty.ok && empty.value.maxSelect).toBeNull();
  });
  it('traži naziv i šifru', () => {
    expect(parseGroupForm({ ...base, name: ' ' }).ok).toBe(false);
    expect(parseGroupForm({ ...base, code: '' }).ok).toBe(false);
  });
});

describe('pomoćne funkcije', () => {
  it('parsira doplatu u minor jedinice', () => {
    expect(parsePriceDeltaMinor('1,50')).toBe(150);
    expect(parsePriceDeltaMinor('-0.5')).toBe(-50);
    expect(parsePriceDeltaMinor('')).toBe(0);
    expect(parsePriceDeltaMinor('abc')).toBeNull();
  });
  it('mapira 409 i 400 na srpski', () => {
    expect(modifierErrorMessage({ status: 409 })).toMatch(/Šifra/);
    expect(modifierErrorMessage({ status: 400 })).toMatch(/najmanji/i);
  });
  it('razlika dodeljenih grupa', () => {
    expect(diffGroupIds(['a', 'b'], ['b', 'c'])).toEqual({ add: ['c'], remove: ['a'] });
  });
  it('dodeljene grupe artikla uključuju sakrivene iz assignedModifierGroupIds', () => {
    // g2 je sakrivena: nema je u modifierGroups (POS prikaz), ali jeste među dodeljenima.
    const p = { modifierGroups: [{ id: 'g1' }], assignedModifierGroupIds: ['g1', 'g2'] };
    expect(assignedGroupIds(p)).toEqual(['g1', 'g2']);
    // Sakrivena dodeljena grupa ostaje u razlici samo dok je korisnik ne isključi.
    expect(diffGroupIds(assignedGroupIds(p), ['g1'])).toEqual({ add: [], remove: ['g2'] });
  });
  it('bez assignedModifierGroupIds vraća se na aktivne grupe', () => {
    expect(assignedGroupIds({ modifierGroups: [{ id: 'g1' }] })).toEqual(['g1']);
    expect(assignedGroupIds(null)).toEqual([]);
  });
  it('pravilo grupe za neograničeno', () => {
    expect(groupRule({ minSelect: 1, maxSelect: null })).toBe('najmanje 1, bez gornje granice');
    expect(groupRule({ minSelect: 1, maxSelect: 3 })).toBe('1–3');
  });
});

describe('minorToInput', () => {
  it('prikazuje cenu sa zarezom bez tačke za hiljade, celobrojnom matematikom', () => {
    expect(minorToInput(250)).toBe('2,50');
    expect(minorToInput(123450)).toBe('1234,50');
    expect(minorToInput(-150)).toBe('-1,50');
    expect(minorToInput(5)).toBe('0,05');
  });
});
