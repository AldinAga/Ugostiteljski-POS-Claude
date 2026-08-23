/**
 * Push delivery provider contract.
 *
 * Same shape as the "real interface + real implementation + honest no-op"
 * pattern used elsewhere in the repo:
 *   - apps/site-gateway/src/components/fiscal/{types,http-provider,mock-provider}.ts
 *   - apps/cloud-api/src/modules/storage/object-storage.service.ts
 *   - apps/cloud-api/src/modules/notifications/providers/queue-provider.interface.ts
 *
 * Callers MUST inspect the per-token outcome. A provider never throws to
 * signal "this message failed"; it returns a classified outcome so the
 * caller can decide between retry (transient), stop (permanent) and revoke
 * (dead device token). A provider only throws for programmer errors.
 */

export type PushPlatform = 'android' | 'ios' | 'web';

export interface PushMessage {
  /** Device token exactly as stored in push_tokens.token. */
  token: string;
  platform: PushPlatform;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

/**
 * Classification of a single (message, token) send attempt.
 *
 * - `ok`                 delivered to the push service; `providerMessageId`
 *                        identifies the receipt/ticket.
 * - `invalid_token`      the token is dead (uninstalled app, rotated
 *                        credential). The caller MUST revoke it
 *                        (push_tokens.revoked_at) and MUST NOT retry.
 * - `transient_failure`  rate limit / 5xx / network. The caller SHOULD retry
 *                        via the queue's native backoff.
 * - `permanent_failure`  malformed message, bad credentials, provider not
 *                        configured. The caller MUST NOT retry.
 */
export type PushOutcomeStatus =
  | 'ok'
  | 'invalid_token'
  | 'transient_failure'
  | 'permanent_failure';

export interface PushOutcome {
  token: string;
  status: PushOutcomeStatus;
  /** Provider receipt/ticket id, present only when status === 'ok'. */
  providerMessageId?: string;
  /** Human-readable reason, present for every non-ok status. */
  error?: string;
}

export interface PushProvider {
  /** Stable identifier used in logs and in delivery error strings. */
  readonly name: string;
  /**
   * False when the provider has no credentials / is explicitly disabled.
   * An unconfigured provider must still implement send(), and send() must
   * return non-ok outcomes — never a fake success.
   */
  isConfigured(): boolean;
  /** Send one batch. Returns exactly one outcome per input message. */
  send(messages: PushMessage[]): Promise<PushOutcome[]>;
}
