# Step-up for PIN and role changes (proposal, no code)

Problem left after the token-freshness work: a thief holding a stolen owner or manager token can
call `PUT /employees/:id/pin` for the owner, then sign in with the new PIN. Freshness makes the old
token die, but the thief now has a valid session of their own.

Proposal: changing a PIN or a role of an account that holds `settings.manage` or is an owner needs
proof of the CURRENT secret, in the same request.

- `PUT /employees/:id/pin` for oneself: body carries `currentPin`; verified with the same argon2
  check and attempt limiter as sign-in (`pin-attempt-limiter`), so it cannot be used to guess PINs.
- For another employee: the caller re-enters their own PIN (`callerPin`), same limiter, audit row
  records who confirmed.
- Role assignment or removal on an owner or on a role holding manager permissions: same
  `callerPin`.
- No `currentPin` for an owner who has none yet (first-run wizard keeps working).
- A lost PIN is reset through the existing owner recovery flow, which does not need the old PIN.

Cost: one extra field on two endpoints, one DTO change, UI prompt in admin-web and pos-web staff
screens. Tests: wrong PIN refused and counted against the limiter, right PIN accepted, stolen token
without the PIN cannot change anything.

Not covered: a thief who also knows the PIN.
