-- When this restaurant's licence became locked, by the SERVER's clock (the time the cloud first saw
-- the lock). A gateway delivers an order it took offline long after it happened, and its
-- occurredAt comes from the till, so the cloud needs a time of its own to say "this order was
-- made before the block". NULL = not locked, or locked before this column existed (then an old
-- order is refused, never guessed in). Additive, nullable, re-runnable.

ALTER TABLE "tenant_licence_state" ADD COLUMN IF NOT EXISTS "blocked_since" timestamp with time zone;
