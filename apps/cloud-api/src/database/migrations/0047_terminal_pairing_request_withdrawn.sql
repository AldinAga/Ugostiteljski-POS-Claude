-- terminal_pairing_requests gains the terminal status 'withdrawn'.
--
-- While the internet is down a manager may approve a waiting till or kitchen screen on a paired
-- till; the gateway then mints the terminal itself and registers it with the next heartbeat. The
-- cloud's copy of that request stayed 'pending', so Upravljanje lokalom kept inviting the owner to
-- approve a device that was already paired, and an owner who did so minted a second, cloud
-- terminal that nobody holds. Once the internet is back the gateway withdraws its copy:
--
--   * pending -> withdrawn only through a conditional UPDATE (this gateway's own request, status =
--     'pending'), the same claim approve and reject use, so approve racing a withdraw has one
--     winner and the loser is told which one won.
--   * withdrawn is terminal: never listed to the owner, never reported to the gateway as a
--     decision, never approvable.
--
-- The CHECK is replaced, not altered (PostgreSQL has no ALTER CONSTRAINT for a CHECK body). DROP
-- ... IF EXISTS first, so applying this file again drops the new constraint and adds it back.
ALTER TABLE "terminal_pairing_requests"
  DROP CONSTRAINT IF EXISTS "terminal_pairing_requests_status_check";
--> statement-breakpoint
ALTER TABLE "terminal_pairing_requests"
  ADD CONSTRAINT "terminal_pairing_requests_status_check"
  CHECK ("status" IN ('pending', 'approved', 'rejected', 'expired', 'withdrawn'));
