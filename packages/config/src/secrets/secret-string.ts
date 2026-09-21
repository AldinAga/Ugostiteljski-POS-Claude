// ─── SecretString ─────────────────────────────────────────────────────────────
// ADR-0022: "secret VALUE never appears in application logs" — enforcement,
// not just convention. Any value resolved through a SecretsProvider should be
// wrapped in this before being held anywhere it might later be logged,
// JSON-serialized, or string-coerced (template literal, `${...}`,
// `String(x)`, `console.log`).
//
// Only `.reveal()` returns the real value. It is meant to be called exactly
// once, at the point the raw value is handed to its actual consumer (e.g. the
// Postgres client, the JWT signer) — every other call site should be able to
// carry the wrapper around without ever touching the plaintext.
const REDACTED = '[REDACTED]';

export class SecretString {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** Returns the real, unredacted value. Call this only at the point of actual use. */
  reveal(): string {
    return this.#value;
  }

  /**
   * Deliberately redacted. `${secretString}`, string concatenation, and any
   * other implicit coercion (including `console.log('%s', secretString)`-
   * style formatting, which calls toString()) all route through here.
   */
  toString(): string {
    return REDACTED;
  }

  /**
   * Deliberately redacted. This is what JSON.stringify calls, so
   * JSON.stringify({ secret: new SecretString('x') }) never contains 'x'.
   */
  toJSON(): string {
    return REDACTED;
  }

  /**
   * Node's util.inspect (and therefore console.log(secretString) directly,
   * as opposed to interpolating it into a string) uses this symbol when
   * present. Without it, console.log would print the private field via
   * default object inspection rather than going through toString().
   */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `SecretString(${REDACTED})`;
  }
}
