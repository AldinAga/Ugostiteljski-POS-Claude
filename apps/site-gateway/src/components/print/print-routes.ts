import type { FastifyInstance } from 'fastify';
import type { Logger } from '../../core/logger.js';
import type { PrintQueueService } from './print-queue.service.js';

/**
 * Print Service HTTP surface (Phase 2 §53-57).
 *
 *   POST   /print/jobs               enqueue an original print job (idempotent per document)
 *   GET    /print/jobs/:id           job status
 *   POST   /print/jobs/:id/reprint   explicit, audited reprint (bypasses duplicate protection)
 *   GET    /printers                 list registered printers
 *   POST   /printers                 register/update a printer
 */
export function registerPrintRoutes(
  gateway: FastifyInstance,
  printQueue: PrintQueueService,
  logger: Logger
): void {
  gateway.post('/print/jobs', async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      locationId?: string;
      documentType?: string;
      documentId?: string;
      printerId?: string;
      payload?: string;
      requestedBy?: string;
    };

    if (!body?.documentType || !body?.documentId || !body?.printerId || !body?.payload) {
      return reply.status(400).send({
        error: 'documentType, documentId, printerId and payload are required',
      });
    }

    const printer = printQueue.getPrinter(body.printerId);
    if (!printer) {
      return reply.status(400).send({ error: `Unknown printerId: ${body.printerId}` });
    }

    try {
      const job = printQueue.enqueue({
        tenantId: body.tenantId,
        locationId: body.locationId,
        documentType: body.documentType,
        documentId: body.documentId,
        printerId: body.printerId,
        payload: body.payload,
        requestedBy: body.requestedBy,
      });
      return reply.status(201).send({ job });
    } catch (error) {
      logger.error({ err: error }, 'Failed to enqueue print job');
      return reply.status(500).send({ error: 'Failed to enqueue print job' });
    }
  });

  gateway.get('/print/jobs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = printQueue.getById(id);
    if (!job) {
      return reply.status(404).send({ error: 'Print job not found' });
    }
    return reply.send({ job });
  });

  gateway.post('/print/jobs/:id/reprint', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { requestedBy?: string; reason?: string } | undefined;

    const job = printQueue.reprint(id, {
      requestedBy: body?.requestedBy,
      reason: body?.reason,
    });

    if (!job) {
      return reply.status(404).send({ error: 'Original print job not found' });
    }

    logger.info(
      {
        originalJobId: id,
        reprintJobId: job.id,
        requestedBy: body?.requestedBy,
        reason: body?.reason,
      },
      'Reprint requested'
    );

    return reply.status(201).send({ job });
  });

  // Alias matching the master spec's explicit "REPRINT" verb: same semantics, body carries the
  // original job id instead of it being a path segment.
  gateway.post('/print/reprint', async (request, reply) => {
    const body = request.body as { jobId?: string; requestedBy?: string; reason?: string };
    if (!body?.jobId) {
      return reply.status(400).send({ error: 'jobId is required' });
    }

    const job = printQueue.reprint(body.jobId, {
      requestedBy: body.requestedBy,
      reason: body.reason,
    });

    if (!job) {
      return reply.status(404).send({ error: 'Original print job not found' });
    }

    logger.info(
      {
        originalJobId: body.jobId,
        reprintJobId: job.id,
        requestedBy: body.requestedBy,
        reason: body.reason,
      },
      'Reprint requested'
    );

    return reply.status(201).send({ job });
  });

  gateway.get('/printers', async (_request, reply) => {
    const printers = printQueue.listPrinters();
    return reply.send({ printers });
  });

  gateway.post('/printers', async (request, reply) => {
    const body = request.body as {
      id?: string;
      name?: string;
      locationId?: string;
      connectionType?: 'network' | 'usb';
      connectionTarget?: string;
      paperWidth?: 58 | 80;
      isDefault?: boolean;
      active?: boolean;
    };

    if (!body?.name || !body?.connectionType || !body?.connectionTarget) {
      return reply
        .status(400)
        .send({ error: 'name, connectionType and connectionTarget are required' });
    }
    if (body.connectionType !== 'network' && body.connectionType !== 'usb') {
      return reply.status(400).send({ error: "connectionType must be 'network' or 'usb'" });
    }
    if (body.paperWidth !== undefined && body.paperWidth !== 58 && body.paperWidth !== 80) {
      return reply.status(400).send({ error: 'paperWidth must be 58 or 80' });
    }

    const printer = printQueue.registerPrinter({
      id: body.id,
      name: body.name,
      locationId: body.locationId,
      connectionType: body.connectionType,
      connectionTarget: body.connectionTarget,
      paperWidth: body.paperWidth ?? 80,
      isDefault: body.isDefault,
      active: body.active,
    });

    logger.info(
      { printerId: printer.id, connectionType: printer.connection_type },
      'Printer registered'
    );

    return reply.status(201).send({ printer });
  });
}
