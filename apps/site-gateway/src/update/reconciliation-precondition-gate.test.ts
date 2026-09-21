import { describe, it, expect } from 'vitest';
import { ReconciliationPreconditionGate } from './reconciliation-precondition-gate.js';

function makeDb(pendingCount: number | null) {
  return {
    prepare: (sql: string) => ({
      get: () => {
        if (pendingCount === null) throw new Error('no such table: fiscal_documents');
        expect(sql).toContain("status = 'pending'");
        return { n: pendingCount };
      },
    }),
  } as any;
}

describe('ReconciliationPreconditionGate', () => {
  it('allows when nothing is pending and the fiscal table is absent (module never initialized)', async () => {
    const gate = new ReconciliationPreconditionGate(makeDb(null), '/tmp/nonexistent-install-root');
    const result = await gate.canProceed();
    expect(result.allowed).toBe(true);
  });

  it('allows when the pending count is zero', async () => {
    const gate = new ReconciliationPreconditionGate(makeDb(0), '/tmp/nonexistent-install-root');
    const result = await gate.canProceed();
    expect(result.allowed).toBe(true);
  });

  it('refuses when a fiscal document is mid-submission, with a human-readable reason', async () => {
    const gate = new ReconciliationPreconditionGate(makeDb(2), '/tmp/nonexistent-install-root');
    const result = await gate.canProceed();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('2 fiscal document');
  });

  it('does not block on disk-space check failure (statfs unsupported/path missing)', async () => {
    // installsRoot deliberately does not exist -> statfsSync throws -> treated as
    // "could not check", per the gate's own doc comment, not a false refusal.
    const gate = new ReconciliationPreconditionGate(
      makeDb(0),
      '/definitely/does/not/exist/on/this/machine'
    );
    const result = await gate.canProceed();
    expect(result.allowed).toBe(true);
  });
});
