/**
 * The parent (Centralni admin) could not give an answer we can trust: network error, timeout,
 * 5xx, or a reply that is not the documented shape. Callers must treat this as "unknown" --
 * keep the last stored state and retry -- never as success and never as "unlicensed".
 */
export class ParentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParentUnavailableError';
  }
}

/** The parent understood the request and refused it with `{code, message}` (4xx). */
export class ParentRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'ParentRequestError';
  }
}
