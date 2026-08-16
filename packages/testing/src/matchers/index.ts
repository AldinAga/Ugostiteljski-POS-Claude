import { expect } from 'vitest';
import { moneyMatchers } from './money';
import { dateMatchers } from './dates';
import { uuidMatchers } from './uuid';
import { apiMatchers } from '../api/matchers';

/**
 * All custom matchers aggregated for registration.
 */
export const allMatchers = {
  ...moneyMatchers,
  ...dateMatchers,
  ...uuidMatchers,
  ...apiMatchers,
};

/**
 * Registers all custom matchers with Vitest's `expect`.
 *
 * Called automatically by the shared setup file. Safe to call multiple times
 * (idempotent re-extension).
 */
export function registerMatchers(): void {
  expect.extend(allMatchers);
}

export { moneyMatchers } from './money';
export { dateMatchers } from './dates';
export { uuidMatchers } from './uuid';
