/**
 * The cloud-signed, single-use approval of ONE storno by a supervisor (POST /auth/approval-assertion).
 * Memory only and never refreshed: it lives two minutes, names one document, and the storno dialog
 * clears it right after the gateway call whatever the result. The supervisor's PIN is never kept
 * anywhere: it goes to the cloud once and is dropped from component state.
 */
let current: string | null = null;

export function setApprovalAssertion(approval: string): void {
  current = approval;
}

export function readApprovalAssertion(): string | null {
  return current;
}

export function clearApprovalAssertion(): void {
  current = null;
}
