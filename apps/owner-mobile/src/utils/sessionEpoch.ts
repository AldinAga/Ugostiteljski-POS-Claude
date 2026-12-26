/**
 * Counts session changes (sign-out, and sign-in to another tenant or account). A request records
 * the value when sent, so a late answer from the previous session can be recognised and dropped.
 * Kept free of imports so authFlow and the API client can both use it in plain node tests.
 */
let epoch = 0;

export function sessionEpoch(): number {
  return epoch;
}

export function advanceSessionEpoch(): void {
  epoch += 1;
}
