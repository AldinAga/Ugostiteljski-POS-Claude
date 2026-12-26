import pino, { type Logger } from 'pino';
import type {
  ActivePushToken,
  DeliveryScope,
  DeliveryStore,
  TenantDemoState,
  WorkerDeliveryStatus,
} from './delivery.store.js';
import type { EmailDeliveryResult, EmailMessage, EmailProvider } from './email.types.js';
import type { WebhookDeliveryResult, WebhookMessage, WebhookProvider } from './webhook.types.js';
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
  /** notification_deliveries.tenant_id — what the scope predicate matches on. */
  tenantId?: string;
  /** notification_deliveries.employee_id (nullable in the real schema). */
  employeeId?: string | null;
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
      this.deliveries.set(seed.deliveryId, {
        status: 'queued',
        ...(seed.tenantId ? { tenantId: seed.tenantId } : {}),
        ...(seed.employeeId ? { employeeId: seed.employeeId } : {}),
      });
    }
    if (seed?.tenantId && seed?.employeeId) {
      this.tokens.set(`${seed.tenantId}:${seed.employeeId}`, seed.tokens ?? []);
    }
  }

  /**
   * The in-memory equivalent of DrizzleDeliveryStore.scopedTo(): a row is
   * visible to a scope only when its tenant (and, when the scope names one,
   * its employee) match. Modelled rather than ignored so the specs can prove
   * a cross-tenant job mutates nothing, which is the whole point of the scope.
   */
  private scoped(scope: DeliveryScope): FakeDeliveryRow | undefined {
    const row = this.deliveries.get(scope.deliveryId);
    if (!row) return undefined;
    if (row.tenantId !== undefined && row.tenantId !== scope.tenantId) return undefined;
    if (scope.employeeId !== undefined && row.employeeId !== undefined) {
      if (row.employeeId !== scope.employeeId) return undefined;
    }
    return row;
  }

  /** Mirrors an UPDATE ... WHERE <scope> that matched zero rows: a no-op. */
  private mutate(scope: DeliveryScope, apply: (row: FakeDeliveryRow) => void): void {
    const row = this.scoped(scope);
    if (!row) return;
    apply(row);
  }

  async getDeliveryStatus(scope: DeliveryScope): Promise<WorkerDeliveryStatus | null> {
    return this.scoped(scope)?.status ?? null;
  }

  /** tenant ids treated as is_demo. */
  readonly demoTenants = new Set<string>();
  /** tenant ids with no tenants row at all (default: every tenant exists). */
  readonly missingTenants = new Set<string>();

  async getTenantDemoState(tenantId: string): Promise<TenantDemoState> {
    if (this.missingTenants.has(tenantId)) return 'missing';
    return this.demoTenants.has(tenantId) ? 'demo' : 'live';
  }

  async markFailedIfQueued(scope: DeliveryScope, error: string): Promise<boolean> {
    const row = this.scoped(scope);
    if (!row || row.status !== 'queued') return false;
    row.status = 'failed';
    row.failedAt = new Date();
    row.error = error;
    return true;
  }

  async listActiveTokens(tenantId: string, employeeId: string): Promise<ActivePushToken[]> {
    const all = this.tokens.get(`${tenantId}:${employeeId}`) ?? [];
    return all.filter((t) => !this.revoked.has(`${tenantId}:${t.token}`));
  }

  async markSent(scope: DeliveryScope, providerMessageId: string | undefined): Promise<void> {
    this.mutate(scope, (row) => {
      row.status = 'sent';
      row.sentAt = new Date();
      row.error = null;
      if (providerMessageId) row.providerMessageId = providerMessageId;
    });
  }

  async markFailed(scope: DeliveryScope, error: string): Promise<void> {
    this.mutate(scope, (row) => {
      row.status = 'failed';
      row.failedAt = new Date();
      row.error = error;
    });
  }

  async markDelivered(scope: DeliveryScope): Promise<void> {
    this.mutate(scope, (row) => {
      // Same sent -> delivered guard the SQL store enforces in its WHERE clause.
      if (row.status !== 'sent') return;
      row.status = 'delivered';
      row.deliveredAt = new Date();
      row.error = null;
    });
  }

  async saveProviderTickets(scope: DeliveryScope, tickets: DeliveryTicket[]): Promise<void> {
    this.mutate(scope, (row) => {
      row.providerTickets = tickets;
    });
  }

  async getProviderTickets(scope: DeliveryScope): Promise<DeliveryTicket[]> {
    return this.scoped(scope)?.providerTickets ?? [];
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

/** Provider double that replays a scripted outcome per send() call. */
export class ScriptedEmailProvider implements EmailProvider {
  readonly sent: EmailMessage[] = [];

  constructor(private readonly script: (message: EmailMessage) => EmailDeliveryResult) {}

  async send(message: EmailMessage): Promise<EmailDeliveryResult> {
    this.sent.push(message);
    return this.script(message);
  }
}

/**
 * Same double for the webhook channel. `sent` records the full message,
 * including url and secret, so a test can assert the worker passed through
 * exactly what cloud-api resolved rather than re-deriving either.
 */
export class ScriptedWebhookProvider implements WebhookProvider {
  readonly sent: WebhookMessage[] = [];

  constructor(private readonly script: (message: WebhookMessage) => WebhookDeliveryResult) {}

  async send(message: WebhookMessage): Promise<WebhookDeliveryResult> {
    this.sent.push(message);
    return this.script(message);
  }
}

export const silentLogger: Logger = pino({ level: 'silent' });
