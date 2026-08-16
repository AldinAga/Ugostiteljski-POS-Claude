import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';

const POLL_INTERVAL_MS = 1000;
const MAX_RETRY_COUNT = 5;

export class OutboxWorker {
  private db: Database.Database;
  private logger: Logger;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;

  constructor(db: Database.Database, logger: Logger) {
    this.db = db;
    this.logger = logger;
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info('Outbox worker started');

    this.intervalId = setInterval(() => {
      this.processBatch();
    }, POLL_INTERVAL_MS);
  }

  stop(): void {
    if (!this.running) return;

    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.logger.info('Outbox worker stopped');
  }

  private processBatch(): void {
    try {
      const messages = this.db
        .prepare(`
          SELECT * FROM outbox
          WHERE processed_at IS NULL AND retry_count < ?
          ORDER BY created_at ASC
          LIMIT 10
        `)
        .all(MAX_RETRY_COUNT) as any[];

      for (const message of messages) {
        this.processMessage(message);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Failed to process outbox batch');
    }
  }

  private processMessage(message: any): void {
    this.logger.debug({ messageId: message.id, eventType: message.event_type }, 'Processing outbox message');

    try {
      // TODO: Implement actual message delivery logic
      // This is a skeleton - in production this would:
      // 1. Send to cloud API
      // 2. Publish to message queue
      // 3. etc.

      // For now, just mark as processed
      this.db
        .prepare('UPDATE outbox SET processed_at = datetime(\'now\') WHERE id = ?')
        .run(message.id);

      this.logger.info({ messageId: message.id }, 'Outbox message processed');
    } catch (error) {
      this.logger.error({ err: error, messageId: message.id }, 'Failed to process outbox message');

      // Increment retry count
      this.db
        .prepare(`
          UPDATE outbox
          SET retry_count = retry_count + 1,
              last_error = ?
          WHERE id = ?
        `)
        .run(error instanceof Error ? error.message : 'Unknown error', message.id);
    }
  }
}
