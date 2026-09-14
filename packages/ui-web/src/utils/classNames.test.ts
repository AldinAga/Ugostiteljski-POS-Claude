import { describe, it, expect } from 'vitest';
import { classNames } from './classNames';

describe('classNames', () => {
  it('joins plain string arguments with a space', () => {
    expect(classNames('a', 'b', 'c')).toBe('a b c');
  });

  it('drops falsy arguments (false, undefined, null, empty string)', () => {
    expect(classNames('a', false, undefined, null, '', 'b')).toBe('a b');
  });

  it('includes numbers by stringifying them', () => {
    expect(classNames('col', 4)).toBe('col 4');
  });

  it('flattens nested arrays', () => {
    expect(classNames('a', ['b', 'c'], 'd')).toBe('a b c d');
  });

  it('includes object keys whose value is truthy (conditional classes)', () => {
    expect(classNames({ active: true, disabled: false, selected: true })).toBe('active selected');
  });

  it('combines strings, arrays and conditional objects together', () => {
    expect(classNames('base', ['a', 'b'], { active: true, hidden: false })).toBe('base a b active');
  });

  it('returns an empty string when nothing resolves to a class', () => {
    expect(classNames(false, undefined, null, { a: false })).toBe('');
  });

  it('called with no arguments returns an empty string', () => {
    expect(classNames()).toBe('');
  });
});
