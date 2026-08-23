import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { PrintQueueService } from './print-queue.service.js';
import type { PrinterSendResult } from './printer-adapter.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('PrintQueueService', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
    db.prepare(
      `INSERT INTO printers (id, name, connection_type, connection_target, paper_width)
       VALUES ('printer-1', 'Cashier', 'network', '192.168.1.50:9100', 80)`
    ).run();
  });

  afterEach(() => {
    db.close();
  });

  describe('enqueue (duplicate-print protection)', () => {
    it('creates a new queued job for a fresh document', () => {
      const service = new PrintQueueService(db, logger);
      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: Buffer.from('hello').toString('base64'),
        requestedBy: 'user-1',
      });

      expect(job.status).toBe('queued');
      expect(job.is_reprint).toBe(0);
      expect(job.document_id).toBe('order-1');
      expect(job.attempt_count).toBe(0);
    });

    it('is idempotent: enqueueing the same document twice returns the same job, not a duplicate', () => {
      const service = new PrintQueueService(db, logger);
      const first = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: Buffer.from('hello').toString('base64'),
      });
      const second = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: Buffer.from('hello-again').toString('base64'),
      });

      expect(second.id).toBe(first.id);

      const count = db
        .prepare(
          `SELECT COUNT(*) as c FROM print_jobs WHERE document_type = 'internal_receipt' AND document_id = 'order-1'`
        )
        .get() as { c: number };
      expect(count.c).toBe(1);
    });

    it('allows separate original jobs for different documents', () => {
      const service = new PrintQueueService(db, logger);
      const a = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'YQ==',
      });
      const b = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-2',
        printerId: 'printer-1',
        payload: 'Yg==',
      });
      expect(a.id).not.toBe(b.id);
    });
  });

  describe('reprint', () => {
    it('bypasses duplicate-print protection and creates a new audited job with is_reprint = 1', () => {
      const service = new PrintQueueService(db, logger);
      const original = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'YQ==',
        requestedBy: 'cashier-1',
      });

      const reprint1 = service.reprint(original.id, {
        requestedBy: 'manager-1',
        reason: 'faded paper',
      });
      const reprint2 = service.reprint(original.id, { requestedBy: 'manager-1' });

      expect(reprint1).not.toBeNull();
      expect(reprint1!.is_reprint).toBe(1);
      expect(reprint1!.id).not.toBe(original.id);
      expect(reprint1!.document_id).toBe('order-1');
      expect(reprint1!.last_error).toContain('faded paper');

      // Two reprints of the same original are both allowed — reprint is explicit and un-deduped.
      expect(reprint2).not.toBeNull();
      expect(reprint2!.id).not.toBe(reprint1!.id);

      const total = db
        .prepare(`SELECT COUNT(*) as c FROM print_jobs WHERE document_id = 'order-1'`)
        .get() as {
        c: number;
      };
      expect(total.c).toBe(3); // 1 original + 2 reprints
    });

    it('returns null for an unknown original job id', () => {
      const service = new PrintQueueService(db, logger);
      expect(service.reprint('does-not-exist')).toBeNull();
    });
  });

  describe('registerPrinter / listPrinters', () => {
    it('registers a network printer and lists it', () => {
      const service = new PrintQueueService(db, logger);
      const printer = service.registerPrinter({
        name: 'Kitchen',
        connectionType: 'network',
        connectionTarget: '10.0.0.5:9100',
        paperWidth: 58,
      });
      expect(printer.name).toBe('Kitchen');
      expect(printer.paper_width).toBe(58);

      const all = service.listPrinters();
      expect(all.map((p) => p.name)).toContain('Kitchen');
      expect(all.map((p) => p.name)).toContain('Cashier');
    });
  });

  describe('worker tick / delivery', () => {
    it('marks a job printed when the sender reports success', async () => {
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({ success: true }));
      const service = new PrintQueueService(db, logger, { sender });

      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: Buffer.from('receipt bytes').toString('base64'),
      });

      await service.tick();

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('printed');
      expect(updated.printed_at).not.toBeNull();
      expect(updated.attempt_count).toBe(1);
      expect(sender).toHaveBeenCalledTimes(1);
      expect(sender).toHaveBeenCalledWith('192.168.1.50:9100', Buffer.from('receipt bytes'));
    });

    it('marks a job failed_retryable with backoff when the sender reports a connection failure', async () => {
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({
        success: false,
        error: 'ECONNREFUSED',
      }));
      const service = new PrintQueueService(db, logger, {
        sender,
        maxAttempts: 5,
        baseBackoffMs: 1000,
      });

      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'aGVsbG8=',
      });

      await service.tick();

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('failed_retryable');
      expect(updated.last_error).toBe('ECONNREFUSED');
      expect(updated.attempt_count).toBe(1);
      expect(updated.next_attempt_at).not.toBeNull();
      expect(new Date(updated.next_attempt_at!).getTime()).toBeGreaterThan(Date.now() - 1000);
    });

    it('does not retry a job before its next_attempt_at backoff window elapses', async () => {
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({
        success: false,
        error: 'timeout',
      }));
      const service = new PrintQueueService(db, logger, { sender, baseBackoffMs: 60_000 });

      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'aGVsbG8=',
      });

      await service.tick(); // attempt 1 -> failed_retryable, next_attempt_at far in the future
      expect(sender).toHaveBeenCalledTimes(1);

      await service.tick(); // should be skipped: not due yet
      expect(sender).toHaveBeenCalledTimes(1);

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('failed_retryable');
      expect(updated.attempt_count).toBe(1);
    });

    it('marks a job failed_terminal after exceeding maxAttempts', async () => {
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({
        success: false,
        error: 'refused',
      }));
      // baseBackoffMs = 0 so retries are immediately due for the test.
      const service = new PrintQueueService(db, logger, {
        sender,
        maxAttempts: 3,
        baseBackoffMs: 0,
      });

      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'aGVsbG8=',
      });

      await service.tick(); // attempt 1 -> failed_retryable
      await service.tick(); // attempt 2 -> failed_retryable
      await service.tick(); // attempt 3 -> failed_terminal

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('failed_terminal');
      expect(updated.attempt_count).toBe(3);
      expect(sender).toHaveBeenCalledTimes(3);
    });

    it('fails terminally without retry when the printer connection type is not network (USB placeholder)', async () => {
      db.prepare(
        `INSERT INTO printers (id, name, connection_type, connection_target, paper_width)
         VALUES ('printer-usb', 'USB Kitchen', 'usb', 'COM3', 80)`
      ).run();
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({ success: true }));
      const service = new PrintQueueService(db, logger, { sender });

      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-usb',
        printerId: 'printer-usb',
        payload: 'aGVsbG8=',
      });

      await service.tick();

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('failed_terminal');
      expect(updated.last_error).toContain('UNSUPPORTED_CONNECTION_TYPE');
      expect(sender).not.toHaveBeenCalled();
    });

    it('never throws out of tick() when the sender rejects (printer failure must not crash the gateway)', async () => {
      const sender = vi.fn(async (): Promise<PrinterSendResult> => {
        throw new Error('socket exploded');
      });
      const service = new PrintQueueService(db, logger, { sender });

      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'aGVsbG8=',
      });

      await expect(service.tick()).resolves.toBeUndefined();

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('failed_retryable');
      expect(updated.last_error).toBe('socket exploded');
    });

    it('marks the job failed_retryable when the referenced printer does not exist', async () => {
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({ success: true }));
      const service = new PrintQueueService(db, logger, { sender });

      // Bypass the route-level printer-existence check to simulate a printer removed after enqueue.
      const job = service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-ghost',
        printerId: 'printer-does-not-exist',
        payload: 'aGVsbG8=',
      });

      await service.tick();

      const updated = service.getById(job.id)!;
      expect(updated.status).toBe('failed_retryable');
      expect(updated.last_error).toBe('PRINTER_NOT_FOUND');
      expect(sender).not.toHaveBeenCalled();
    });
  });

  describe('start/stop', () => {
    it('runs tick() on an interval while started and stops cleanly', async () => {
      vi.useFakeTimers();
      const sender = vi.fn(async (): Promise<PrinterSendResult> => ({ success: true }));
      const service = new PrintQueueService(db, logger, { sender, pollIntervalMs: 100 });

      service.enqueue({
        documentType: 'internal_receipt',
        documentId: 'order-1',
        printerId: 'printer-1',
        payload: 'aGVsbG8=',
      });

      service.start();
      await vi.advanceTimersByTimeAsync(150);
      service.stop();

      expect(sender).toHaveBeenCalled();
      vi.useRealTimers();
    });
  });
});
