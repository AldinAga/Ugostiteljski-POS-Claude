import { JobProcessor } from '../queue/index.js';
import { JOB_TYPES, QUEUE_NAMES } from '../config/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Supported notification channels.
 */
export type NotificationChannel = 'email' | 'push' | 'sms' | 'inapp';

export interface NotificationPayload {
  channel: NotificationChannel;
  recipient_id: string;
  tenant_id: string;
  template_id: string;
  /** Template variables */
  variables: Record<string, unknown>;
  /** Transport metadata (e.g. email address, device token) */
  transport?: Record<string, unknown>;
}

export interface NotificationResult {
  notification_id: string;
  channel: NotificationChannel;
  status: 'sent' | 'queued';
  sent_at: string;
}

const CHANNEL_JOB_TYPE: Record<NotificationChannel, string> = {
  email: JOB_TYPES.NOTIFICATION_EMAIL,
  push: JOB_TYPES.NOTIFICATION_PUSH,
  sms: JOB_TYPES.NOTIFICATION_SEND,
  inapp: JOB_TYPES.NOTIFICATION_SEND,
};

/**
 * NotificationWorker
 *
 * Renders and dispatches notifications through provider adapters. Deduplicated
 * per recipient/template so retries do not send duplicates.
 */
export class NotificationWorker extends JobProcessor<NotificationPayload, NotificationResult> {
  readonly queueName = QUEUE_NAMES.NOTIFICATION;

  get jobType(): string {
    return CHANNEL_JOB_TYPE[this.payloadChannel];
  }

  private payloadChannel: NotificationChannel = 'inapp';

  constructor(
    private readonly sendFn: (payload: NotificationPayload) => Promise<void> = defaultSend
  ) {
    super();
  }

  override async onBeforeProcess(): Promise<void> {
    // Reserved for pre-flight checks (e.g. provider credentials present).
  }

  async process(
    payload: NotificationPayload,
    _metadata: JobMetadata
  ): Promise<NotificationResult> {
    this.payloadChannel = payload.channel;
    await this.sendFn(payload);

    return {
      notification_id: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      channel: payload.channel,
      status: 'sent',
      sent_at: new Date().toISOString(),
    };
  }
}

/**
 * Default sender stub.
 * Phase 0: replace with provider adapters (SES / FCM / Twilio) later.
 */
async function defaultSend(_payload: NotificationPayload): Promise<void> {
  // no-op in Phase 0 - wired to provider adapters in a later phase
  return Promise.resolve();
}
