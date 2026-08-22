-- Enforce one entitlement snapshot per (tenant, revision).
--
-- `revision` has no column of its own — it lives inside the signed `payload` jsonb
-- (see EntitlementSigner / EntitlementPayload), so this is an expression index over
-- (payload->>'revision')::int rather than a plain composite index.
--
-- Why: CentralSubscriptionService.issueSnapshotFor derives the next revision from a
-- non-transactional read of the existing snapshots, then EntitlementService.issueSnapshot
-- INSERTs. Two concurrent subscription mutations for the same tenant could both read the
-- same value and both succeed, producing two distinct signed snapshots that claim the same
-- revision number. This index is the authoritative race-free guard; the service catches the
-- resulting 23505 and retries with a freshly re-read MAX(revision).
--
-- NOTE: if a database already contains duplicate (tenant_id, revision) snapshot rows from
-- before this fix, this statement will fail — resolve those rows (renumber or drop the
-- superseded snapshot) before applying, rather than dropping the constraint.

CREATE UNIQUE INDEX IF NOT EXISTS "entitlement_snapshots_tenant_revision_idx"
  ON "entitlement_snapshots" USING btree ("tenant_id", (("payload" ->> 'revision')::int));
