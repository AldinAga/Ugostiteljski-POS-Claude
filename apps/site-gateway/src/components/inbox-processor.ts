import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';

const POLL_INTERVAL_MS = 1000;

export class InboxProcessor {
  private db: Database.Database;
  private logger: Logger;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private processedIds = new Set<string>();

  constructor(db: Database.Database, logger: Logger) {
    this.db = db;
    this.logger = logger;
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info('Inbox processor started');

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
    this.logger.info('Inbox processor stopped');
  }

  private processBatch(): void {
    try {
      const messages = this.db
        .prepare(`
          SELECT * FROM inbox
          WHERE processed_at IS NULL
          ORDER BY received_at ASC
          LIMIT 10
        `)
        .all() as any[];

      for (const message of messages) {
        this.processMessage(message);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Failed to process inbox batch');
    }
  }

  private processMessage(message: any): void {
    // Deduplication check
    if (this.processedIds.has(message.id)) {
      this.logger.debug({ messageId: message.id }, 'Skipping duplicate inbox message');
      return;
    }

    this.logger.debug(
      { messageId: message.id, messageType: message.message_type },
      'Processing inbox message'
    );

    try {
      // TODO: Implement actual message processing logic
      // This is a skeleton - in production this would:
      // 1. Parse the message
      // 2. Validate and apply to local state
      // 3. Trigger local updates
      // 4. Notify WebSocket clients

      // Mark as processed
      this.db
        .prepare('UPDATE inbox SET processed_at = datetime(\'now\') WHERE id = ?')
        .run(message.id);

      this.processedIds.add(message.id);

      this.logger.info({ messageId: message.id }, 'Inbox message processed');
    } catch (error) {
      this.logger.error({ err: error, messageId: message.id }, 'Failed to process inbox message');
    }
  }
}
