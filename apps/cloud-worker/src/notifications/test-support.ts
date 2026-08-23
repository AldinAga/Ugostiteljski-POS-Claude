import pino, { type Logger } from 'pino';
import type { ActivePushToken, DeliveryStore, WorkerDeliveryStatus } from './delivery.store.js';
import type { ReceiptCheckPayload, ReceiptScheduler } from './receipt-scheduler.js';
import type {
  DeliveryTicket,
  PushReceipt,
  PushReceiptLookup,
  PushReceiptProvider,
} from './receipt-types.js';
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
  /** Mirrors notification_deliveries.provider_tickets (jsonb). */
  providerTickets?: DeliveryTicket[] | null;
  sentAt?: Date | null;
  deliveredAt?: Date | null;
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

  async markDelivered(deliveryId: string): Promise<void> {
    const row = this.deliveries.get(deliveryId);
    if (!row) throw new Error(`no delivery ${deliveryId}`);
    // Same sent -> delivered guard the SQL store enforces in its WHERE clause.
    if (row.status !== 'sent') return;
    row.status = 'delivered';
    row.deliveredAt = new Date();
    row.error = null;
  }

  async saveProviderTickets(deliveryId: string, tickets: DeliveryTicket[]): Promise<void> {
    const row = this.deliveries.get(deliveryId);
    if (!row) throw new Error(`no delivery ${deliveryId}`);
    row.providerTickets = tickets;
  }

  async getProviderTickets(deliveryId: string): Promise<DeliveryTicket[]> {
    return this.deliveries.get(deliveryId)?.providerTickets ?? [];
  }

  async revokeToken(tenantId: string, token: string): Promise<void> {
    this.revoked.add(`${tenantId}:${token}`);
  }
}

/**
 * Receipt-provider double.
 *
 * `receipts` is a ticketId -> receipt map; a ticket id ABSENT from it models
 * Expo's "no receipt published yet", which is the case the reconciliation
 * service must re-schedule rather than fail.
 */
export class ScriptedReceiptProvider implements PushReceiptProvider {
  readonly name = 'scripted-receipts';
  readonly requested: string[][] = [];

  constructor(
    private readonly lookup: (ticketIds: string[]) => PushReceiptLookup,
    private readonly configured = true
  ) {}

  static from(
    receipts: Record<string, PushReceipt>,
    extra: Omit<PushReceiptLookup, 'receipts'> = {}
  ): ScriptedReceiptProvider {
    return new ScriptedReceiptProvider(() => ({ receipts, ...extra }));
  }

  isConfigured(): boolean {
    return this.configured;
  }

  async getReceipts(ticketIds: string[]): Promise<PushReceiptLookup> {
    this.requested.push(ticketIds);
    return this.lookup(ticketIds);
  }
}

/** Records what would have been scheduled instead of touching Redis. */
export class RecordingReceiptScheduler implements ReceiptScheduler {
  readonly scheduled: Array<{ payload: ReceiptCheckPayload; delayMs: number }> = [];

  async schedule(payload: ReceiptCheckPayload, delayMs: number): Promise<void> {
    this.scheduled.push({ payload, delayMs });
  }
}

/** Provider double that replays a scripted outcome per token. */
export class ScriptedPushProvider implements PushProvider {
  readonly name = 'scripted';
  readonly sent: PushMessage[][] = [];

  constructor(
    private readonly script: (message: PushMessage) => Omit<PushOutcome, 'token'>,
    private readonly configured = true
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
