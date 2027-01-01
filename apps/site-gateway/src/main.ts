import { createGateway } from './core/gateway.js';
import { loadConfig, parseFiscalProduction, parseSplitByItem } from './config/index.js';
import { resolveGatewaySecrets } from './bootstrap/resolve-secrets.js';
import { createLogger } from './core/logger.js';
import { createDatabase } from './database/connection.js';
import { registerHealthRoutes } from './api/health.js';
import { registerBackupRoutes } from './api/backup-routes.js';
import { registerApiRoutes } from './api/routes.js';
import { registerAdminPage } from './api/admin-page.js';
import { registerStickerPage } from './api/sticker-page.js';
import { baseLinkInput, registerCloudLinkRoutes } from './api/cloud-link-routes.js';
import { logHardLockAllowlist } from './components/hard-lock-allowlist-check.js';
import os from 'node:os';
import {
  applyCloudLink,
  getLinkState,
  isLinkedOrHandConfigured,
  linkToCloud,
  recordCredentialCheck,
  tryBeginLink,
  readCloudLinkMeta,
  setLinkState,
} from './bootstrap/cloud-link.js';
import { registerMetricsRoutes } from './api/metrics-routes.js';
import { gatewayHelmetOptions, registerAppHosting } from './api/app-hosting.js';
import { gatewayCorsOptions } from './api/cors-options.js';
import {
  GATEWAY_UNLINKED_MESSAGE,
  judgeTerminalLink,
  registerCloudProxy,
} from './api/cloud-proxy.js';
import { registerLocalWebSocket } from './api/websocket.js';
import type { LocalBoardFn } from './api/kds-local-routes.js';
import { KdsChangeWatcher } from './components/kds/kds-change-watcher.js';
import { MetricsService } from './components/metrics.service.js';
import { OutboxWorker } from './components/outbox-worker.js';
import { SnapshotWorker } from './components/snapshot-worker.js';
import { HeartbeatWorker } from './components/heartbeat-worker.js';
import { FiscalLocationState } from './components/fiscal/fiscal-location-state.js';
import {
  HttpProviderModeClient,
  ProviderModePuller,
} from './components/fiscal/fiscal-provider-mode.js';
import { AnnounceWorker } from './components/announce-worker.js';
import { ClaimWatcher } from './components/claim-watcher.js';
import { dockerAddressWarning, lanUrls, routeAddress } from './components/lan-urls.js';
import {
  applyLinkedOfflineTerminals,
  applyRevokedTerminals,
  applyUnlinkedOfflineTerminals,
  buildTerminalReport,
  offlineLinkMisses,
} from './components/terminal-report.js';
import { UpdateWorker, defaultInstallsRoot, hasTrustedPublicKey } from './update/update-worker.js';
import { InboxProcessor } from './components/inbox-processor.js';
import {
  HardLockManager,
  hardLockAllowlist,
  installHardLock,
  locationPrinterLookup,
  startLockTimer,
  paidOrderLookup,
  openOrderLookup,
} from './components/hard-lock.js';
import { LicenceStore } from './licensing/licence-store.js';
import { LicenceClient } from './licensing/licence-client.js';
import { LicenceManager, loadRootKeySet } from './licensing/licence-manager.js';
import { TrustedClock } from './licensing/trusted-clock.js';
import { LocalKdsService } from './components/kds/local-kds.service.js';
import { createKdsSyncHooks } from './components/kds/kds-sync-hooks.js';
import { DevicePairingService } from './components/device-pairing.js';
import { HttpTerminalClaimClient } from './components/cloud-terminal-claim.js';
import { DeviceAuthService, registerDeviceAuth } from './core/device-auth.js';
import { EmployeeAssertionVerifier } from './core/employee-assertion.js';
import { WsTicketStore, registerWsTicketRoute } from './core/ws-ticket.js';
import { registerDeviceSelfRoute } from './core/device-self.js';
import {
  createShutdown,
  requestCloudLinkRestart,
  RESTART_EXIT_CODE,
  trackConnections,
} from './core/shutdown.js';
import {
  beginPendingBoot,
  checkLocalReady,
  finishPendingBoot,
  type PendingUpdate,
} from './update/pending-update.js';
import { PairingAttemptLimiter } from './core/pairing-rate-limit.js';
import { ModuleAccessResolver } from './components/module-access-resolver.js';
import { PrintQueueService } from './components/print/print-queue.service.js';
import { registerPrintRoutes } from './components/print/print-routes.js';
import { FiscalizationService } from './components/fiscal/fiscalization.service.js';
import { HttpStornoThresholdClient } from './components/fiscal/storno-threshold-client.js';
import { StornoThresholdPuller } from './components/fiscal/storno-threshold-puller.js';
import { registerFiscalRoutes } from './components/fiscal/fiscal-routes.js';
import { ReceiptModeService } from './components/fiscal/receipt-mode.service.js';
import { registerReceiptRoutes } from './components/fiscal/receipt-routes.js';
import { fiscalServiceOptions } from './components/fiscal/fiscal-lock-wiring.js';
import { LocalOrderService } from './components/orders/local-order.service.js';
import { registerOrderRoutes } from './components/orders/order-routes.js';
import { PairingRequestStore } from './components/pairing-requests.js';
import { PairingRequestRelay } from './components/pairing-request-relay.js';
import {
  HttpCloudOrderClient,
  UnconfiguredCloudOrderClient,
} from './components/orders/cloud-order-client.js';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';

/**
 * `pending` comes from boot.ts, which already counted this boot; undefined means it did not (no
 * install layout known there), and then the boot is counted here.
 */
export async function bootstrap(pending?: PendingUpdate | null, guardInstallsRoot?: string | null) {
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
    if (linkResult.namesNote) logger.info(linkResult.namesNote);
  } else if (linkResult.skipped) {
    logger.warn(linkResult.skipped);
  }
  if (linkResult.protectNote) logger.info(linkResult.protectNote);

  logger.info({ config: { port: config.PORT, host: config.HOST } }, 'Starting site gateway');

  // An update that restarted us is judged here. The boot is counted before anything else can
  // crash, and a new version that keeps failing is rolled back instead of crash-looping.
  const installsRoot =
    guardInstallsRoot ?? config.UPDATE_INSTALLS_ROOT ?? defaultInstallsRoot(config.dataDir);
  const pendingUpdate =
    pending !== undefined
      ? pending
      : await beginPendingBoot(
          { installsRoot },
          { logger, restart: () => process.exit(RESTART_EXIT_CODE) }
        );

  const db = createDatabase(config.database);
  logger.info('Database connected');
  // Settled once per start, from the decryption applyCloudLink already did: a credential this
  // machine cannot open makes the gateway "relink" (not linked, takes a new code) instead of a
  // "Povezan" that cannot authenticate. The per-request routes only read the mark.
  recordCredentialCheck(db, linkResult.credentialUnreadable === true);

  // The licence: this gateway is an on-prem installation of Centralni admin (phase 2). It runs
  // on the stored signed licence offline; the parent only refreshes it.
  const { keySet: rootKeySet, error: rootKeySetError } = loadRootKeySet(
    config.CENTRAL_ADMIN_ROOT_KEYSET
  );
  if (rootKeySetError) logger.error(rootKeySetError);
  // The operator can compare this with the key set shown at Centralni admin (out of band).
  if (rootKeySet)
    logger.info({ issuedAt: rootKeySet.issued_at }, 'CENTRAL_ADMIN_ROOT_KEYSET pinned');
  if (!rootKeySet) {
    logger.warn(
      'CENTRAL_ADMIN_ROOT_KEYSET is not set or invalid: no licence can be verified, the gateway stays hard-locked'
    );
  }
  if (!config.CENTRAL_ADMIN_URL) {
    logger.warn('CENTRAL_ADMIN_URL is not set: the licence can be neither activated nor refreshed');
  }
  const licenceStore = new LicenceStore(db, config.dataDir);
  // An insecure CENTRAL_ADMIN_URL leaves the gateway without a parent (it runs on a stored
  // licence or stays locked) rather than talking to it over plain http.
  let licenceClient: LicenceClient | null = null;
  if (config.CENTRAL_ADMIN_URL) {
    try {
      licenceClient = new LicenceClient({
        baseUrl: config.CENTRAL_ADMIN_URL,
        timeoutMs: config.SYNC_REQUEST_TIMEOUT_MS ?? 15000,
        allowInsecure: config.CENTRAL_ADMIN_ALLOW_INSECURE === '1',
      });
    } catch (err) {
      logger.error((err as Error).message);
    }
  }
  const licence = new LicenceManager({
    store: licenceStore,
    client: licenceClient,
    rootKeySet,
    rootKeySetError,
    logger,
    version: config.UPDATE_CURRENT_VERSION ?? '0.0.0',
    safeModeAllowed: hardLockAllowlist(config),
    heartbeatIntervalMs: config.LICENCE_HEARTBEAT_INTERVAL_MS,
  });
  const trustedClock = new TrustedClock(db, {
    memory: () => {
      try {
        return licenceStore.getMemory();
      } catch {
        return null;
      }
    },
  });
  logHardLockAllowlist(config, logger);
  const hardLockManager = new HardLockManager(
    config,
    {
      licence,
      clock: trustedClock,
      db,
      // A receipt may be printed while locked only for a bill of this location that is paid.
      isPaidOrder: paidOrderLookup(db),
      isOpenOrder: openOrderLookup(db),
      isLocationPrinter: locationPrinterLookup(db),
    },
    logger
  );
  // The lock is evaluated only on demand, so without this a quiet till would never record when
  // it was last unlocked (lockedAt is built from that). Once at start, then every 30 s.
  const stopLockTimer = startLockTimer(hardLockManager);
  // Pairing requests and their decisions travel on this gateway's own cloud identity (the relay
  // below). Unlinked: no client, so nothing is relayed and nobody can approve in the cloud.
  const cloudTerminalClient =
    config.DEVICE_ID && config.DEVICE_CREDENTIAL
      ? new HttpTerminalClaimClient({
          baseUrl: config.cloudApiBaseUrl,
          deviceId: config.DEVICE_ID,
          deviceCredential: config.DEVICE_CREDENTIAL,
        })
      : null;
  const devicePairing = new DevicePairingService(config, db, logger);
  const moduleAccess = new ModuleAccessResolver(config, licence);
  const printQueue = new PrintQueueService(db, logger);
  const fiscalProduction = parseFiscalProduction(config.FISCAL_PRODUCTION);
  // Fail-open flag: say so at every start, so a production server that forgot it is visible.
  if (!fiscalProduction) {
    logger.warn(
      'Zaštita od mock profila ISKLJUČENA (FISCAL_PRODUCTION nije 1): mock fiskalni profil može da izdaje MOCK- račune. Na produkcionom serveru ovo mora biti uključeno.'
    );
  }
  const receiptMode = new ReceiptModeService(db);
  const fiscalService = new FiscalizationService(db, logger, {
    ...fiscalServiceOptions(hardLockManager, fiscalProduction, () => trustedClock.getTrustedNow()),
    isTraining: (tenantId, locationId) => receiptMode.isTraining({ tenantId, locationId }),
  });
  const localOrderService = new LocalOrderService(db, logger, {
    timeZone: config.LOCATION_TIMEZONE,
    // The trusted clock never runs behind what Centralni admin or the cloud last vouched for, so a
    // till whose clock was set back still dates its orders (createdAt) after that point.
    now: () => trustedClock.getTrustedNow(),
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

  // The stored licence, verified offline before any network call.
  const initialLicence = licence.evaluate();
  logger.info(
    {
      state: initialLicence.state,
      reason: initialLicence.reason,
      revision: initialLicence.revision,
      installationId: initialLicence.installationId,
      modules: initialLicence.modules,
    },
    'Licence loaded'
  );

  // `metricsService` is passed in so the HTTP request-duration hook is the first onRequest hook
  // on the instance (ahead of device-auth and hard-lock) -- see components/http-metrics.ts.
  const gateway = createGateway(config, logger, metricsService);
  // Every connection, so a shutdown can end the ones that would never end by themselves.
  const connections = trackConnections(gateway.server);

  // INBOUND device authentication -- default-deny, registered FIRST so an unauthenticated
  // request never reaches the hard-lock evaluation, a route handler, or the database.
  // See core/device-auth.ts for the exemption list and the no-transitional-mode decision, and
  // docs/architecture/deployment-topology.md §5.1 ("LAN nije trusted") for the requirement.
  const deviceAuth = new DeviceAuthService(db, logger);
  const pairingLimiter = new PairingAttemptLimiter();
  const wsTickets = new WsTicketStore();
  registerDeviceAuth(gateway, deviceAuth, logger, {
    wsTickets,
    adminToken: config.GATEWAY_ADMIN_TOKEN,
    // An unlinked gateway takes its pairing code without a token (see UNLINKED_ONLY_ROUTES).
    isLinked: () => isLinkedOrHandConfigured(config.dataDir, db, config),
  });

  // Hard lock (before business routes; health/pairing exempt inside): route table on onRequest,
  // the print body on preHandler. One function, shared with the tests.
  installHardLock(gateway, hardLockManager);

  // After the hard lock, which decides per licence state whether a ticket is handed out: a plain
  // expiry still gets one (the board stays readable), a blocked or unactivated licence gets the
  // kitchen gate's 402/423 (components/hard-lock.ts, hard-lock-route-inventory.test.ts).
  registerWsTicketRoute(gateway, wsTickets);
  registerDeviceSelfRoute(gateway);

  await gateway.register(helmet, gatewayHelmetOptions());
  await gateway.register(cors, gatewayCorsOptions(config.corsOrigins));
  // @fastify/websocket lives in its own scope with the gateway's `/ws` route: at the root its
  // onRoute hook rewrapped the proxy's /ws/kds route and closed every kitchen socket (see
  // registerLocalWebSocket).
  // pairing:generate / pairing:verify are HTTP-only (api/routes.ts) -- see websocket.ts's doc
  // comment on handleWebSocketMessage for why the WS duplicate of those was removed rather than
  // wired up with devicePairing here.
  // The kitchen screen's socket for when the cloud is gone (/ws/kds-local, T-044): the board it
  // pushes comes from the local kitchen routes, which hand their builder over once registered.
  const kdsLocalBoard: { build: LocalBoardFn | null } = { build: null };
  // The same verdict the REST routes give a terminal (revoked gateway, pending or unlinked
  // terminal). Read per call: heartbeatWorker is created further down, before any socket opens.
  const terminalLinkChecks = {
    linkRevoked: () => getLinkState(config.dataDir, db) === 'revoked',
    offlineLinkPossible: () =>
      heartbeatWorker !== null && getLinkState(config.dataDir, db) !== 'revoked',
    offlineLinkMisses: (deviceId: string) => offlineLinkMisses(db, deviceId),
  };
  await registerLocalWebSocket(gateway, logger, {
    boardSource: kdsLocalBoard,
    getLicenceState: () => hardLockManager.getHardLockState(),
    watcher: new KdsChangeWatcher(db),
    allowedHostnames: (config.GATEWAY_HOSTNAMES ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    currentDevice: (deviceId) => deviceAuth.authenticateById(deviceId),
    checkTerminalLink: (device) => {
      try {
        return judgeTerminalLink(device, terminalLinkChecks);
      } catch {
        // Unknown state: refusing is the safe side, as the proxy does.
        return { status: 503, code: 'TERMINAL_NOT_LINKED', message: GATEWAY_UNLINKED_MESSAGE };
      }
    },
  });

  // snapshotWorker is created further down; its status is only read per request, after listen().
  const backup = () => snapshotWorker.status();
  registerHealthRoutes(gateway, config, hardLockManager, devicePairing, fiscalService, backup);
  // One instance: the approved credential it holds lives in its memory, so the routes and the
  // relay that fills it must share it.
  const pairingRequests = new PairingRequestStore(db);
  // Void routes and a till's local device approval verify the acting employee offline with the
  // employee assertion public key (not the licence key), against the same rollback-resistant
  // clock the hard lock uses.
  const employeeVerifier = new EmployeeAssertionVerifier({
    publicKey: config.EMPLOYEE_ASSERTION_PUBLIC_KEY,
    now: () => trustedClock.getTrustedNow(),
    logger,
    observeIssuedAt: (issuedAt) => trustedClock.observeTrustedTime(issuedAt),
  });
  registerApiRoutes(gateway, db, logger, licence, hardLockManager, devicePairing, moduleAccess, {
    pairingLimiter,
    pairingRequests,
    // Revoked counts as not linked: the cloud would refuse to relay the request to the owner.
    isCloudLinked: () => isLinkedOrHandConfigured(config.dataDir, db, config),
    // Read per request (the relay is declared below). No relay means no cloud path to the owner
    // at all (unlinked or revoked), and then the till is not offered to mint terminals either.
    // The flag goes stale while the relay is idle, but a till can only approve a pending request,
    // and while one is pending the relay calls the cloud every 2 s, so it is fresh when it matters.
    isCloudReachable: () => pairingRequestRelay?.cloudReachable ?? true,
    employeeVerifier,
  });
  registerAdminPage(gateway, {
    isLinked: () => isLinkedOrHandConfigured(config.dataDir, db, config),
    // A hand-configured gateway has no link file, so no names: the chooser says just "Povezan".
    linkedNames: () => readCloudLinkMeta(config.dataDir),
  });
  // currentLanUrls is declared further down; it is only called per request, after listen().
  registerStickerPage(gateway, { lanUrls: () => currentLanUrls(), hostname: () => os.hostname() });
  registerCloudLinkRoutes(gateway, {
    config,
    logger,
    db,
    onLinked: () => requestCloudLinkRestart(shutdown),
    activateLicence: (code) => licence.activate(code),
    licenceStatus: () => licence.evaluate(),
  });

  registerPrintRoutes(gateway, printQueue, logger);
  registerFiscalRoutes(gateway, fiscalService, logger, employeeVerifier, {
    splitByItem: parseSplitByItem(config.FISCAL_SPLIT_BY_ITEM),
    receiptMode,
  });
  registerReceiptRoutes(gateway, receiptMode, localOrderService, employeeVerifier);
  registerOrderRoutes(
    gateway,
    localOrderService,
    logger,
    employeeVerifier,
    cloudOrders,
    receiptMode
  );
  registerMetricsRoutes(gateway, metricsService);

  // The till and kitchen apps, and their cloud calls, from this gateway's own LAN origin.
  await registerAppHosting(gateway, {
    posDist: config.POS_WEB_DIST,
    kdsDist: config.KDS_WEB_DIST,
    logger,
  });
  if (config.DEVICE_ID && config.DEVICE_CREDENTIAL) {
    await registerCloudProxy(gateway, {
      cloudApiUrl: (config.CLOUD_API_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
      deviceId: config.DEVICE_ID,
      deviceCredential: config.DEVICE_CREDENTIAL,
      allowedHostnames: (config.GATEWAY_HOSTNAMES ?? '').split(',').filter((h) => h.trim()),
      // An offline-added terminal is only promised a link while something can still deliver it:
      // the heartbeat worker exists (it is declared below; this runs per request) and the cloud
      // has not revoked this gateway.
      offlineLinkPossible: () =>
        heartbeatWorker !== null && getLinkState(config.dataDir, db) !== 'revoked',
      offlineLinkMisses: (deviceId) => offlineLinkMisses(db, deviceId),
      // A replaced gateway answers its terminals itself and never forwards its dead credential.
      linkRevoked: () => getLinkState(config.dataDir, db) === 'revoked',
      // The kitchen board and bump are answered here first (offline kitchen, local KDS plan).
      // serveLocalWhilePending is left off ON PURPOSE: with it on, the gateway's own board (which
      // only knows orders sent from here) would replace the cloud's while changes are unsynced,
      // and a QR or other-device ticket would vanish from the screen. Instead the cloud's board is
      // overlaid with the local bumps it has not heard yet (api/kds-local-routes.ts).
      localKds: {
        service: new LocalKdsService(db, logger, {
          now: () => trustedClock.getTrustedNow(),
          floorMs: () => trustedClock.getFloorMs(),
        }),
        getLicenceState: () => hardLockManager.getHardLockState(),
        onLocalBoard: (build) => {
          kdsLocalBoard.build = build;
        },
      },
    });
  } else {
    // Not paired with the cloud yet: there is no identity to forward, so no proxy rather than one
    // that would send anonymous calls.
    logger.warn(
      'Cloud proxy (/api/backend, /ws/kds) is not enabled: DEVICE_ID/DEVICE_CREDENTIAL are not set'
    );
  }

  const kdsSyncHooks = createKdsSyncHooks({ db, logger, cloudOrders });
  const outboxWorker = new OutboxWorker(db, logger, {
    onSyncAnswer: kdsSyncHooks.onSyncAnswer,
    onSnapshotRequired: kdsSyncHooks.onSnapshotRequired,
    isFinalRejection: kdsSyncHooks.isFinalRejection,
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
  const inboxProcessor = new InboxProcessor(db, logger, { licence });
  const snapshotWorker = new SnapshotWorker(db, logger, {
    snapshotDir: config.snapshotDir,
    intervalMs: config.SNAPSHOT_INTERVAL_MS,
    retentionCount: config.SNAPSHOT_RETENTION_COUNT,
  });
  registerBackupRoutes(gateway, snapshotWorker);

  // The LAN address handed to tills goes first when it is the one on the route to the cloud: a
  // Docker bridge or a VPN sorts before the shop LAN and would send a till nowhere. Refreshed now
  // and then, since DHCP can move it.
  let preferredLanAddress: string | null = null;
  const refreshRouteAddress = () =>
    routeAddress(config.CLOUD_API_URL ?? 'http://localhost:3000').then((address) => {
      preferredLanAddress = address;
    });
  await refreshRouteAddress();
  const routeRefresh = setInterval(() => void refreshRouteAddress(), 5 * 60_000);
  routeRefresh.unref();
  const currentLanUrls = () => lanUrls(undefined, config.PORT, undefined, preferredLanAddress);
  const dockerWarning = dockerAddressWarning();
  if (dockerWarning) logger.warn(dockerWarning);

  // Device heartbeat -> cloud-api (Phase 0 §8). Only runs once the gateway has been
  // paired (DEVICE_CREDENTIAL issued at pairing-code redemption) and a heartbeat
  // endpoint can be resolved (config.heartbeatEndpointUrl requires DEVICE_ID); before
  // pairing there is no credential to authenticate with, so the worker stays off.
  const heartbeatWorker =
    config.heartbeatEndpointUrl &&
    config.DEVICE_CREDENTIAL &&
    // A revoked credential never works again; the owner links the gateway afresh instead.
    getLinkState(config.dataDir, db) !== 'revoked'
      ? new HeartbeatWorker(logger, {
          endpointUrl: config.heartbeatEndpointUrl,
          credential: config.DEVICE_CREDENTIAL,
          intervalMs: config.HEARTBEAT_INTERVAL_MS,
          requestTimeoutMs: config.HEARTBEAT_REQUEST_TIMEOUT_MS,
          // Not invented when unset: the cloud then simply shows no version.
          appVersion: config.UPDATE_CURRENT_VERSION,
          lanUrls: currentLanUrls,
          terminalReport: () => buildTerminalReport(db, logger),
          revokeAllTerminals: () => {
            devicePairing.revokeAllTerminals();
          },
          onRevoked: () => setLinkState(db, 'revoked'),
          revokeTerminals: (cloudIds) => applyRevokedTerminals(db, devicePairing, logger, cloudIds),
          linkOfflineTerminals: (ids) => applyLinkedOfflineTerminals(db, logger, ids),
          offlineNotLinked: (ids) => applyUnlinkedOfflineTerminals(db, logger, ids),
        })
      : null;

  // Pairing by approval: carries waiting requests to the owner and the decisions back. Only with a
  // cloud identity that still works; it shares the routes' store, where approved outcomes wait.
  const pairingRequestRelay =
    cloudTerminalClient && getLinkState(config.dataDir, db) !== 'revoked'
      ? new PairingRequestRelay({
          store: pairingRequests,
          pairing: devicePairing,
          client: cloudTerminalClient,
          logger,
        })
      : null;

  // The owner sets the storno approval threshold in the cloud; this gateway pulls it onto its
  // fiscal profile. Same gating as the relay: a cloud identity that still works.
  const stornoThresholdPuller =
    config.DEVICE_ID && config.DEVICE_CREDENTIAL && getLinkState(config.dataDir, db) !== 'revoked'
      ? new StornoThresholdPuller({
          client: new HttpStornoThresholdClient({
            baseUrl: config.cloudApiBaseUrl,
            deviceId: config.DEVICE_ID,
            deviceCredential: config.DEVICE_CREDENTIAL,
          }),
          store: fiscalService,
          logger,
          tenantId: config.TENANT_ID,
        })
      : null;

  // Demo or live, as the cloud sees this gateway's location. Without it a real fiscal profile is
  // never used (FiscalizationService holds the document), so it runs whenever the link works.
  const providerModePuller =
    config.DEVICE_ID && config.DEVICE_CREDENTIAL && getLinkState(config.dataDir, db) !== 'revoked'
      ? new ProviderModePuller({
          client: new HttpProviderModeClient({
            baseUrl: config.cloudApiBaseUrl,
            deviceId: config.DEVICE_ID,
            deviceCredential: config.DEVICE_CREDENTIAL,
          }),
          state: new FiscalLocationState(db),
          logger,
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
          installsRoot,
          // .env still names the old version until the new one proves itself, and the worker
          // would offer the update it just installed again.
          currentVersion: pendingUpdate?.to ?? config.UPDATE_CURRENT_VERSION ?? '0.0.0',
          intervalMs: config.UPDATE_CHECK_INTERVAL_MS,
          requestTimeoutMs: config.UPDATE_REQUEST_TIMEOUT_MS,
          shutdown: (signal, code) => shutdown(signal, code),
          db,
        })
      : null;

  // Whoever installed the gateway reads its address off the console, and an unlinked (or revoked)
  // one announces it to the cloud so the wizard can find it.
  const addresses = currentLanUrls();
  logger.info(`Gateway adrese: ${addresses.length > 0 ? addresses.join(', ') : '(nijedna)'}`);
  const announceWorker = config.CLOUD_API_URL
    ? new AnnounceWorker(logger, {
        db,
        cloudApiUrl: config.CLOUD_API_URL,
        lanUrls: currentLanUrls,
        hostname: () => os.hostname(),
        isLinked: () => isLinkedOrHandConfigured(config.dataDir, db, config),
      })
    : null;
  // Links this gateway itself once the owner types the claim code it shows. The arguments are
  // the ones POST /api/cloud-link uses; the restart is the same too.
  const claimWatcher = config.CLOUD_API_URL
    ? new ClaimWatcher(logger, {
        db,
        cloudApiUrl: config.CLOUD_API_URL,
        isLinked: () => isLinkedOrHandConfigured(config.dataDir, db, config),
        beginLink: tryBeginLink,
        link: async (code) => {
          const result = await linkToCloud({
            ...baseLinkInput({ config, db, activateLicence: (c) => licence.activate(c) }),
            cloudApiUrl: config.CLOUD_API_URL!,
            code,
            name: 'Gateway',
          });
          logger.info(
            { deviceId: result.link.deviceId },
            'Gateway linked to the cloud by claim code; restarting to load the new identity'
          );
          setTimeout(() => requestCloudLinkRestart(shutdown), 500);
        },
      })
    : null;
  if (announceWorker) {
    announceWorker.start();
    claimWatcher?.start();
  } else {
    logger.warn('Announce worker not started: CLOUD_API_URL is not set');
  }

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
  if (pairingRequestRelay) {
    pairingRequestRelay.start();
  } else {
    logger.warn('Pairing request relay not started: the gateway is not linked to the cloud');
  }
  providerModePuller?.start();
  if (stornoThresholdPuller) {
    stornoThresholdPuller.start();
  } else {
    logger.warn('Storno threshold puller not started: the gateway is not linked to the cloud');
  }
  if (updateWorker) {
    updateWorker.start();
  } else {
    logger.warn(
      'Update worker not started: device not paired, or UPDATE_TRUSTED_PUBLIC_KEY unset/invalid'
    );
  }

  // Licence heartbeat (every 5 min, records server time) and refresh (new revision or hourly);
  // also retries an activation the parent did not answer at pairing time.
  licence.start();

  // Bounded: see core/shutdown.ts for why gateway.close() alone could hang the post-link restart.
  const shutdown = createShutdown({
    logger,
    gateway,
    connections,
    stops: [
      { name: 'hard-lock-timer', run: () => stopLockTimer() },
      { name: 'licence', run: () => licence.stop() },
      { name: 'outbox-worker', run: () => outboxWorker.stop() },
      { name: 'inbox-processor', run: () => inboxProcessor.stop() },
      { name: 'print-queue', run: () => printQueue.stop() },
      { name: 'fiscalization', run: () => fiscalService.stop() },
      { name: 'snapshot-worker', run: () => snapshotWorker.stop() },
      { name: 'heartbeat-worker', run: () => heartbeatWorker?.stop() },
      { name: 'pairing-request-relay', run: () => pairingRequestRelay?.stop() },
      { name: 'storno-threshold-puller', run: () => stornoThresholdPuller?.stop() },
      { name: 'fiscal-provider-mode-puller', run: () => providerModePuller?.stop() },
      { name: 'announce-worker', run: () => announceWorker?.stop() },
      { name: 'claim-watcher', run: () => claimWatcher?.stop() },
      { name: 'update-worker', run: () => updateWorker?.stop() },
      { name: 'device-pairing', run: () => devicePairing.stop() },
    ],
    after: [
      {
        name: 'database',
        run: () => {
          db.close();
        },
      },
    ],
    exit: (code) => process.exit(code),
  });

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await gateway.listen({ port: config.PORT, host: config.HOST });
  logger.info(`Site gateway running on http://${config.HOST}:${config.PORT}`);

  if (pendingUpdate) {
    // In the background: the readiness poll may run for minutes and must not hold up bootstrap.
    finishPendingBoot({ installsRoot }, pendingUpdate, {
      logger,
      checkReady: () => checkLocalReady(config.PORT, fetch, config.HOST),
      restart: () => void shutdown('update-rollback', RESTART_EXIT_CODE),
    }).catch((err) => logger.error({ err }, 'Provera novog update-a nije mogla da se završi'));
  }
}
