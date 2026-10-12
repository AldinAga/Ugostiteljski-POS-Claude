import { createGateway } from './core/gateway.js';
import { loadConfig } from './config/index.js';
import { resolveGatewaySecrets } from './bootstrap/resolve-secrets.js';
import { createLogger } from './core/logger.js';
import { createDatabase } from './database/connection.js';
import { registerHealthRoutes } from './api/health.js';
import { registerApiRoutes } from './api/routes.js';
import { registerAdminPage } from './api/admin-page.js';
import { registerCloudLinkRoutes } from './api/cloud-link-routes.js';
import { applyCloudLink } from './bootstrap/cloud-link.js';
import { registerMetricsRoutes } from './api/metrics-routes.js';
import { setupWebSocket } from './api/websocket.js';
import { MetricsService } from './components/metrics.service.js';
import { OutboxWorker } from './components/outbox-worker.js';
import { SnapshotWorker } from './components/snapshot-worker.js';
import { HeartbeatWorker } from './components/heartbeat-worker.js';
import { UpdateWorker, defaultInstallsRoot, hasTrustedPublicKey } from './update/update-worker.js';
import { InboxProcessor } from './components/inbox-processor.js';
import { EntitlementCacheService } from './components/entitlement-cache.js';
import { HardLockManager } from './components/hard-lock.js';
import { DevicePairingService } from './components/device-pairing.js';
import { DeviceAuthService, registerDeviceAuth } from './core/device-auth.js';
import { EmployeeAssertionVerifier } from './core/employee-assertion.js';
import { PairingAttemptLimiter } from './core/pairing-rate-limit.js';
import { ModuleAccessResolver } from './components/module-access-resolver.js';
import { PrintQueueService } from './components/print/print-queue.service.js';
import { registerPrintRoutes } from './components/print/print-routes.js';
import { FiscalizationService } from './components/fiscal/fiscalization.service.js';
import { registerFiscalRoutes } from './components/fiscal/fiscal-routes.js';
import { LocalOrderService } from './components/orders/local-order.service.js';
import { registerOrderRoutes } from './components/orders/order-routes.js';
import {
  HttpCloudOrderClient,
  UnconfiguredCloudOrderClient,
} from './components/orders/cloud-order-client.js';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';

async function bootstrap() {
  // ADR-0022 secrets wiring (site-gateway side — cloud-api is the reference
  // implementation, this follows the same four-step pattern unchanged). Must
  // run BEFORE loadConfig(), same constraint as cloud-api's resolveRequiredSecrets:
  // loadConfig() reads process.env synchronously at call time, not later.
  await resolveGatewaySecrets();

  // The first pass resolves DATA_DIR (possibly from .env); the stored cloud link then fills
  // whatever identity the environment leaves empty, and the second pass picks that up.
  const linkResult = applyCloudLink(loadConfig().dataDir);
  const config = loadConfig();
  const logger = createLogger(config);
  if (linkResult.replacedEnvIdentity) {
    logger.warn(
      { envDeviceId: linkResult.replacedEnvIdentity },
      'cloud-link.json replaces the DEVICE_ID/DEVICE_CREDENTIAL set in the environment'
    );
  }
  if (linkResult.applied.length > 0) {
    logger.info({ keys: linkResult.applied }, 'Cloud link loaded from cloud-link.json');
  } else if (linkResult.skipped) {
    logger.warn(linkResult.skipped);
  }

  logger.info({ config: { port: config.PORT, host: config.HOST } }, 'Starting site gateway');

  const db = createDatabase(config.database);
  logger.info('Database connected');

  // Initialize entitlement / pairing components (shared SQLite connection)
  const entitlementCache = new EntitlementCacheService(config, db, logger);
  const hardLockManager = new HardLockManager(config, entitlementCache, logger);
  const devicePairing = new DevicePairingService(config, db, logger);
  const moduleAccess = new ModuleAccessResolver(config, entitlementCache);
  const printQueue = new PrintQueueService(db, logger);
  const fiscalService = new FiscalizationService(db, logger);
  const localOrderService = new LocalOrderService(db, logger, {
    timeZone: config.LOCATION_TIMEZONE,
  });
  // The gateway's own device-authenticated read of cloud orders (table adoption / confirmation).
  // Unpaired: every adopt is refused as "server unreachable" rather than trusting anyone else.
  const cloudOrders =
    config.DEVICE_ID && config.DEVICE_CREDENTIAL
      ? new HttpCloudOrderClient({
          baseUrl: config.cloudApiBaseUrl,
          deviceId: config.DEVICE_ID,
          credential: config.DEVICE_CREDENTIAL,
          gatewayId: config.SITE_ID ?? config.DEVICE_ID,
          timeoutMs: config.SYNC_REQUEST_TIMEOUT_MS ?? 10000,
        })
      : new UnconfiguredCloudOrderClient();
  const metricsService = new MetricsService(db);

  // Initial entitlement fetch (non-fatal)
  logger.info('Fetching initial entitlement snapshot...');
  const initialResult = await entitlementCache.refresh();
  if (initialResult.error && !initialResult.snapshot) {
    logger.warn({ error: initialResult.error }, 'Initial entitlement fetch failed (will retry)');
  } else if (initialResult.snapshot) {
    logger.info(
      {
        status: initialResult.snapshot.status,
        revision: initialResult.snapshot.revision,
        modules: initialResult.snapshot.features,
      },
      'Entitlement snapshot loaded'
    );
  }

  // `metricsService` is passed in so the HTTP request-duration hook is the first onRequest hook
  // on the instance (ahead of device-auth and hard-lock) -- see components/http-metrics.ts.
  const gateway = createGateway(config, logger, metricsService);

  // INBOUND device authentication -- default-deny, registered FIRST so an unauthenticated
  // request never reaches the hard-lock evaluation, a route handler, or the database.
  // See core/device-auth.ts for the exemption list and the no-transitional-mode decision, and
  // docs/architecture/deployment-topology.md §5.1 ("LAN nije trusted") for the requirement.
  const deviceAuth = new DeviceAuthService(db, logger);
  const pairingLimiter = new PairingAttemptLimiter();
  registerDeviceAuth(gateway, deviceAuth, logger, { adminToken: config.GATEWAY_ADMIN_TOKEN });

  // Hard-lock middleware (before business routes; health/pairing exempt inside)
  gateway.addHook('onRequest', async (request, reply) => {
    await hardLockManager.hardLockMiddleware(request as any, reply as any);
    if (reply.sent) return;
  });

  await gateway.register(helmet, { global: true });
  await gateway.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
  });
  await gateway.register(websocket, {
    options: { maxPayload: 1048576 },
  });

  registerHealthRoutes(gateway, config, hardLockManager, devicePairing);
  registerApiRoutes(
    gateway,
    db,
    logger,
    entitlementCache,
    hardLockManager,
    devicePairing,
    moduleAccess,
    { pairingLimiter }
  );
  registerAdminPage(gateway);
  registerCloudLinkRoutes(gateway, {
    config,
    logger,
    onLinked: () => void shutdown('cloud-link'),
  });

  registerPrintRoutes(gateway, printQueue, logger);
  registerFiscalRoutes(gateway, fiscalService, logger);
  // Void routes verify the acting employee offline with the employee assertion public key (not
  // the licence key), against the same rollback-resistant clock the entitlement cache uses.
  registerOrderRoutes(
    gateway,
    localOrderService,
    logger,
    new EmployeeAssertionVerifier({
      publicKey: config.EMPLOYEE_ASSERTION_PUBLIC_KEY,
      now: () => entitlementCache.getTrustedNow(),
      logger,
      observeIssuedAt: (issuedAt) => entitlementCache.observeTrustedTime(issuedAt),
    }),
    cloudOrders
  );
  registerMetricsRoutes(gateway, metricsService);

  // pairing:generate / pairing:verify are HTTP-only (api/routes.ts) -- see websocket.ts's doc
  // comment on handleWebSocketMessage for why the WS duplicate of those was removed rather than
  // wired up with devicePairing here.
  setupWebSocket(gateway, logger);

  const outboxWorker = new OutboxWorker(db, logger, {
    syncEndpointUrl: config.syncEndpointUrl,
    gatewayId: config.SITE_ID ?? config.DEVICE_ID ?? 'unknown',
    tenantId: config.TENANT_ID,
    // Authenticates every /sync/events delivery (cloud-api SyncDeviceAuthGuard), and is
    // what the cloud derives the event's tenant from. Same pairing-issued credential the
    // HeartbeatWorker below uses — unset until the device is paired, in which case the
    // worker logs a loud error and the cloud rejects deliveries with 401.
    deviceId: config.DEVICE_ID,
    deviceCredential: config.DEVICE_CREDENTIAL,
    pollIntervalMs: config.SYNC_POLL_INTERVAL_MS,
    batchSize: config.SYNC_BATCH_SIZE,
    deadLetterAfterRejections: config.SYNC_DEAD_LETTER_AFTER_REJECTIONS,
    retryBaseMs: config.SYNC_RETRY_BASE_MS,
    retryMaxMs: config.SYNC_RETRY_MAX_MS,
    requestTimeoutMs: config.SYNC_REQUEST_TIMEOUT_MS,
  });
  const inboxProcessor = new InboxProcessor(db, logger, { entitlementCache });
  const snapshotWorker = new SnapshotWorker(db, logger, {
    snapshotDir: config.snapshotDir,
    intervalMs: config.SNAPSHOT_INTERVAL_MS,
    retentionCount: config.SNAPSHOT_RETENTION_COUNT,
  });

  // Device heartbeat -> cloud-api (Phase 0 §8). Only runs once the gateway has been
  // paired (DEVICE_CREDENTIAL issued at pairing-code redemption) and a heartbeat
  // endpoint can be resolved (config.heartbeatEndpointUrl requires DEVICE_ID); before
  // pairing there is no credential to authenticate with, so the worker stays off.
  const heartbeatWorker =
    config.heartbeatEndpointUrl && config.DEVICE_CREDENTIAL
      ? new HeartbeatWorker(logger, {
          endpointUrl: config.heartbeatEndpointUrl,
          credential: config.DEVICE_CREDENTIAL,
          intervalMs: config.HEARTBEAT_INTERVAL_MS,
          requestTimeoutMs: config.HEARTBEAT_REQUEST_TIMEOUT_MS,
        })
      : null;

  // ADR-0021 field-device updates. Same fail-safe gating as heartbeatWorker
  // above (unpaired device or missing/malformed trusted key => stays off,
  // loudly) plus its own requirement: a syntactically valid Ed25519 public
  // key, checked once at startup rather than discovered as a verify()
  // failure on every tick.
  const updateWorker =
    config.updateChannelEndpointUrl &&
    config.DEVICE_CREDENTIAL &&
    hasTrustedPublicKey(config.UPDATE_TRUSTED_PUBLIC_KEY)
      ? new UpdateWorker(logger, {
          deviceId: config.DEVICE_ID!,
          credential: config.DEVICE_CREDENTIAL,
          updateChannelEndpointUrl: config.updateChannelEndpointUrl,
          trustedPublicKey: config.UPDATE_TRUSTED_PUBLIC_KEY,
          installsRoot: config.UPDATE_INSTALLS_ROOT ?? defaultInstallsRoot(config.dataDir),
          currentVersion: config.UPDATE_CURRENT_VERSION ?? '0.0.0',
          intervalMs: config.UPDATE_CHECK_INTERVAL_MS,
          requestTimeoutMs: config.UPDATE_REQUEST_TIMEOUT_MS,
          serviceName: 'ugostiteljski-pos-site-gateway',
          serviceScriptPath: process.argv[1],
          db,
        })
      : null;

  outboxWorker.start();
  inboxProcessor.start();
  printQueue.start();
  fiscalService.start();
  snapshotWorker.start();
  if (heartbeatWorker) {
    heartbeatWorker.start();
  } else {
    logger.warn(
      'Heartbeat worker not started: DEVICE_ID/DEVICE_CREDENTIAL not configured (device not yet paired)'
    );
  }
  if (updateWorker) {
    updateWorker.start();
  } else {
    logger.warn(
      'Update worker not started: device not paired, or UPDATE_TRUSTED_PUBLIC_KEY unset/invalid'
    );
  }

  // Periodic entitlement refresh
  const refreshIntervalMs = config.ENTITLEMENT_REFRESH_INTERVAL_MS ?? 300000;
  const entitlementRefreshTimer = setInterval(async () => {
    try {
      const result = await entitlementCache.refresh();
      if (result.error && !result.snapshot) {
        logger.warn({ error: result.error }, 'Entitlement refresh failed');
      } else if (result.snapshot) {
        logger.info(
          {
            status: result.snapshot.status,
            revision: result.snapshot.revision,
            isFresh: result.isFresh,
          },
          'Entitlement refreshed'
        );
        await hardLockManager.forceRefresh();
      }
    } catch (error) {
      logger.error({ err: error }, 'Entitlement refresh error');
    }
  }, refreshIntervalMs);
  if (typeof entitlementRefreshTimer.unref === 'function') {
    entitlementRefreshTimer.unref();
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    clearInterval(entitlementRefreshTimer);
    outboxWorker.stop();
    inboxProcessor.stop();
    printQueue.stop();
    fiscalService.stop();
    snapshotWorker.stop();
    heartbeatWorker?.stop();
    updateWorker?.stop();
    devicePairing.stop();
    await gateway.close();
    db.close();
    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await gateway.listen({ port: config.PORT, host: config.HOST });
  logger.info(`Site gateway running on http://${config.HOST}:${config.PORT}`);
}

bootstrap().catch((err) => {
  console.error('Failed to start gateway:', err);
  process.exit(1);
});
