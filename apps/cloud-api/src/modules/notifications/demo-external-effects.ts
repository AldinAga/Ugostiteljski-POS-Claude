import type { NotificationChannel } from './notification-rule-engine.service';

/**
 * Demo tenants (tenants.is_demo) must never cause a real external effect: no push to a
 * device, no POST to a webhook endpoint, no e-mail to a stranger's address. The one
 * exception is e-mail to a single address the owner names in DEMO_MAIL_ALLOWLIST, so a
 * demo can show a real mail arriving. The address lives in the environment only.
 *
 * The block is an honest `failed` delivery row carrying this reason, never a fake `sent`
 * and never a silent drop. There is no dedicated "skipped" status in the enum.
 */
export function demoBlockedReason(channel: NotificationChannel): string {
  return `Demo tenant: ${channel} delivery is blocked and nothing was sent (DEMO_MAIL_ALLOWLIST permits e-mail to one owner-approved address only).`;
}

/**
 * Exactly one address is supported. A value holding a comma (or anything that is not a
 * single address) can never equal a recipient, so a misconfigured list blocks everything
 * instead of widening the allowance.
 */
export function isDemoMailAllowed(
  to: string,
  allowlist: string | undefined = process.env.DEMO_MAIL_ALLOWLIST
): boolean {
  const allowed = allowlist?.trim().toLowerCase();
  if (!allowed) return false;
  return to.trim().toLowerCase() === allowed;
}
