import { isValidUuidV7 } from '@pos/contracts';

/**
 * UUID validation matchers.
 *
 * The system uses UUIDv7 for all identifiers (see `@pos/contracts`), so tests
 * should assert that a generated/mocked ID is a *valid v7* rather than just any
 * UUID-looking string.
 */

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Asserts `received` is a structurally valid UUID (v4 or v7).
 */
export const toBeUuid = (received: unknown) => {
  const pass =
    typeof received === 'string' &&
    (isValidUuidV7(received) || UUID_V4_REGEX.test(received));

  return {
    pass,
    message: () =>
      pass
        ? `expected ${String(received)} not to be a valid UUID`
        : `expected ${String(received)} to be a valid UUID`,
  };
};

/**
 * Asserts `received` is a valid UUIDv7 specifically.
 */
export const toBeUuidV7 = (received: unknown) => {
  const pass = typeof received === 'string' && isValidUuidV7(received);

  return {
    pass,
    message: () =>
      pass
        ? `expected ${String(received)} not to be a valid UUIDv7`
        : `expected ${String(received)} to be a valid UUIDv7`,
  };
};

export const uuidMatchers = {
  toBeUuid,
  toBeUuidV7,
};
