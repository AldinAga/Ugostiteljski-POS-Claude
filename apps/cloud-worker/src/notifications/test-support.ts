import pino, { type Logger } from 'pino';
import type { ActivePushToken, DeliveryStore, WorkerDeliveryStatus } from './delivery.store.js';
import type { PushMessage, PushOutcome, PushProvider } from './types.js';

/**
 * TEST-ONLY doubles. Nothing in src/ imports this outside *.test.ts.
 *
 * It lives under src/ (and therefore lands in dist/) on purpose: tsconfig
 * excludes `**\/*.test.ts` from the build, so parking the doubles in a
 * `.test.ts` file would leave them untypechecked by `tsc --noEmit` (Vitest
 * does not typecheck). A few unused KB in dist is the cheaper trade.
 */

/**
 * In-memory DeliveryStore double.
 *
 * Deliberately models the same three tables' worth of state the real store
 * touches (delivery status/error/provider id, token revocation) so the
 * reconciliation assertions in the tests are about observable row state, not
 * about which methods were called.
 */
export interface FakeDeliveryRow {
  status: WorkerDeliveryStatus;
  error?: string | null;
  providerMessageId?: string | null;
  sentAt?: Date | null;
  failedAt?: Date | null;
}

export class FakeDeliveryStore implements DeliveryStore {
  readonly deliveries = new Map<string, FakeDeliveryRow>();
  /** key: `${tenantId}:${employeeId}` */
  readonly tokens = new Map<string, ActivePushToken[]>();
  readonly revoked = new Set<string>();

  constructor(seed?: {
    deliveryId?: string;
    tenantId?: string;
    employeeId?: string;
    tokens?: ActivePushToken[];
  }) {
    if (seed?.deliveryId) {
      this.deliveries.set(seed.deliveryId, { status: 'queued' });
    }
    if (seed?.tenantId && seed?.employeeId) {
      this.tokens.set(`${seed.tenantId}:${seed.employeeId}`, seed.tokens ?? []);
    }
  }

  async getDeliveryStatus(deliveryId: string): Promise<WorkerDeliveryStatus | null> {
    return this.deliveries.get(deliveryId)?.status ?? null;
  }

  async listActiveTokens(tenantId: string, employeeId: string): Promise<ActivePushToken[]> {
    const all = this.tokens.get(`${tenantId}:${employeeId}`) ?? [];
    return all.filter((t) => !this.revoked.has(`${tenantId}:${t.token}`));
  }

  async markSent(deliveryId: string, providerMessageId: string | undefined): Promise<void> {
    const row = this.deliveries.get(deliveryId);
    if (!row) throw new Error(`no delivery ${deliveryId}`);
    row.status = 'sent';
    row.sentAt = new Date();
    row.error = null;
    if (providerMessageId) row.providerMessageId = providerMessageId;
  }

  async markFailed(deliveryId: string, error: string): Promise<void> {
    const row = this.deliveries.get(deliveryId);
    if (!row) throw new Error(`no delivery ${deliveryId}`);
    row.status = 'failed';
    row.failedAt = new Date();
    row.error = error;
  }

  async revokeToken(tenantId: string, token: string): Promise<void> {
    this.revoked.add(`${tenantId}:${token}`);
  }
}

/** Provider double that replays a scripted outcome per token. */
export class ScriptedPushProvider implements PushProvider {
  readonly name = 'scripted';
  readonly sent: PushMessage[][] = [];

  constructor(
    private readonly script: (message: PushMessage) => Omit<PushOutcome, 'token'>,
    private readonly configured = true,
  ) {}

  isConfigured(): boolean {
    return this.configured;
  }

  async send(messages: PushMessage[]): Promise<PushOutcome[]> {
    this.sent.push(messages);
    return messages.map((m) => ({ token: m.token, ...this.script(m) }));
  }
}

export const silentLogger: Logger = pino({ level: 'silent' });
