import { env } from './config/index.js';
import { logger } from './config/logger.js';
import { connectRedis, disconnectRedis } from './queue/index.js';
import { startHealthServer } from './health/index.js';
import { buildWorkerRegistry, closeWorkerRegistry } from './workers/index.js';

/**
 * Main entrypoint for the cloud-worker background process.
 */
async function main(): Promise<void> {
  logger.info(
    {
      service: 'cloud-worker',
      env: env.NODE_ENV,
      concurrency: env.WORKER_CONCURRENCY,
      prefix: env.QUEUE_PREFIX,
    },
    'Starting Ugostiteljski POS cloud worker'
  );

  // Connect to Redis
  await connectRedis();

  // Build queues + workers
  const registry = await buildWorkerRegistry();
  logger.info(
    {
      workers: registry.workers.length,
      queues: registry.queues.length,
      health_port: env.HEALTH_PORT,
    },
    'Workers registered'
  );

  // Expose health / metrics
  const { server } = startHealthServer(registry.queues, registry.workers);
  logger.info({ port: env.HEALTH_PORT }, 'Health server started');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, 'Shutting down');
    server.close();

    await closeWorkerRegistry(registry);
    await disconnectRedis();

    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  process.on('uncaughtException', (error) => {
    logger.error({ error }, 'Uncaught exception');
    void shutdown('uncaughtException');
  });

  process.on('unhandledRejection', (reason) => {
    logger.error({ error: reason }, 'Unhandled rejection');
  });
}

main().catch((error) => {
  logger.error({ error }, 'Fatal error during startup');
  process.exit(1);
});
