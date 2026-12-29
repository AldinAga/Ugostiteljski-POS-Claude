-- When this restaurant's licence became locked, by the SERVER's clock (the time the cloud first saw
-- the lock). A gateway delivers an order it took offline long after it happened, and its
-- occurredAt comes from the till, so the cloud needs a time of its own to say "this order was
-- made before the block".
-- NULL = not locked, OR locked with no known start: locked before this column existed, or never
-- licensed. The time is stamped only on the step from a valid licence into the lock, so a
-- restaurant that was already blocked when this migration ran stays NULL and its old orders are
-- refused, never guessed in. An expiry by date still has its own time (the end of grace).
-- Additive, nullable, re-runnable.

ALTER TABLE "tenant_licence_state" ADD COLUMN IF NOT EXISTS "blocked_since" timestamp with time zone;
