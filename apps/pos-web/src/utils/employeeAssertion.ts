/**
 * The cloud-signed statement of who is logged in at this till and which void permissions they
 * hold. The Site Gateway refuses payment and item voids without it (it used to trust the device
 * credential alone, so anyone at a paired till could void). It is fetched after login from
 * POST /auth/gateway-assertion and sent on gateway requests as X-Employee-Assertion.
 *
 * Memory only, like the session's CSRF token: it is a bearer statement for one employee, and a
 * copy in localStorage would outlive the logout that is supposed to end it.
 */
let current: string | null = null;

export function setEmployeeAssertion(assertion: string): void {
  current = assertion;
}

export function readEmployeeAssertion(): string | null {
  return current;
}

export function clearEmployeeAssertion(): void {
  current = null;
}
