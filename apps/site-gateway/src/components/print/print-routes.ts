import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../../core/logger.js';
import { resolveTenantScope } from '../../core/device-auth.js';
import type { PrintQueueService } from './print-queue.service.js';

/**
 * Print Service HTTP surface (Phase 2 §53-57).
 *
 *   POST   /print/jobs               enqueue an original print job (idempotent per document)
 *   GET    /print/jobs/:id           job status
 *   POST   /print/jobs/:id/reprint   explicit, audited reprint (bypasses duplicate protection)
 *   GET    /printers                 list registered printers
 *   POST   /printers                 register/update a printer
 *
 * SECURITY: behind the device-auth hook (core/device-auth.ts). Tenant/location come from the
 * authenticated device -- a caller-supplied tenantId used to decide which tenant's
 * duplicate-print constraint a job was filed under, and an open POST /printers let anyone on
 * the LAN re-point a printer's `connectionTarget` at a host they controlled and receive every
 * receipt.
 */

const JobIdParams = Type.Object(
  { id: Type.String({ minLength: 1, maxLength: 64 }) },
  { additionalProperties: false }
);

export function registerPrintRoutes(
  gateway: FastifyInstance,
  printQueue: PrintQueueService,
  logger: Logger
): void {
  gateway.post(
    '/print/jobs',
    {
      schema: {
        body: Type.Object(
          {
            tenantId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            locationId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            documentType: Type.String({ minLength: 1, maxLength: 64 }),
            documentId: Type.String({ minLength: 1, maxLength: 64 }),
            printerId: Type.String({ minLength: 1, maxLength: 64 }),
            // Base64-encoded pre-rendered ESC/POS byte stream.
            payload: Type.String({ minLength: 1, maxLength: 2_000_000 }),
            requestedBy: Type.Optional(Type.String({ maxLength: 64 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        tenantId?: string;
        locationId?: string;
        documentType: string;
        documentId: string;
        printerId: string;
        payload: string;
        requestedBy?: string;
      };

      const scope = resolveTenantScope(request, reply, body);
      if (!scope) return reply;

      const printer = printQueue.getPrinter(body.printerId);
      if (!printer) {
        return reply.status(400).send({ error: `Unknown printerId: ${body.printerId}` });
      }

      try {
        const job = printQueue.enqueue({
          tenantId: scope.tenantId,
          locationId: scope.locationId,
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
    }
  );

  gateway.get('/print/jobs/:id', { schema: { params: JobIdParams } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = printQueue.getById(id);
    if (!job || job.tenant_id !== request.tenantId) {
      return reply.status(404).send({ error: 'Print job not found' });
    }
    return reply.send({ job });
  });

  gateway.post(
    '/print/jobs/:id/reprint',
    {
      schema: {
        params: JobIdParams,
        body: Type.Optional(
          Type.Object(
            {
              requestedBy: Type.Optional(Type.String({ maxLength: 64 })),
              reason: Type.Optional(Type.String({ maxLength: 500 })),
            },
            { additionalProperties: false }
          )
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as { requestedBy?: string; reason?: string } | undefined;

      // Ownership BEFORE the reprint: reprint deliberately bypasses duplicate protection, so a
      // cross-tenant reprint would emit another business's receipt on this site's printer.
      const original = printQueue.getById(id);
      if (!original || original.tenant_id !== request.tenantId) {
        return reply.status(404).send({ error: 'Original print job not found' });
      }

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
    }
  );

  // Alias matching the master spec's explicit "REPRINT" verb: same semantics, body carries the
  // original job id instead of it being a path segment.
  gateway.post(
    '/print/reprint',
    {
      schema: {
        body: Type.Object(
          {
            jobId: Type.String({ minLength: 1, maxLength: 64 }),
            requestedBy: Type.Optional(Type.String({ maxLength: 64 })),
            reason: Type.Optional(Type.String({ maxLength: 500 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as { jobId: string; requestedBy?: string; reason?: string };

      const original = printQueue.getById(body.jobId);
      if (!original || original.tenant_id !== request.tenantId) {
        return reply.status(404).send({ error: 'Original print job not found' });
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
    }
  );

  gateway.get('/printers', async (_request, reply) => {
    const printers = printQueue.listPrinters();
    return reply.send({ printers });
  });

  gateway.post(
    '/printers',
    {
      schema: {
        body: Type.Object(
          {
            id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            name: Type.String({ minLength: 1, maxLength: 200 }),
            locationId: Type.Optional(Type.String({ maxLength: 64 })),
            connectionType: Type.Union([Type.Literal('network'), Type.Literal('usb')]),
            connectionTarget: Type.String({ minLength: 1, maxLength: 200 }),
            paperWidth: Type.Optional(Type.Union([Type.Literal(58), Type.Literal(80)])),
            isDefault: Type.Optional(Type.Boolean()),
            active: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        id?: string;
        name: string;
        locationId?: string;
        connectionType: 'network' | 'usb';
        connectionTarget: string;
        paperWidth?: 58 | 80;
        isDefault?: boolean;
        active?: boolean;
      };

      const scope = resolveTenantScope(request, reply, { locationId: body.locationId });
      if (!scope) return reply;

      const printer = printQueue.registerPrinter({
        id: body.id,
        name: body.name,
        locationId: scope.locationId,
        connectionType: body.connectionType,
        connectionTarget: body.connectionTarget,
        paperWidth: body.paperWidth ?? 80,
        isDefault: body.isDefault,
        active: body.active,
      });

      logger.info(
        {
          printerId: printer.id,
          connectionType: printer.connection_type,
          deviceId: request.device?.id,
        },
        'Printer registered'
      );

      return reply.status(201).send({ printer });
    }
  );
}
