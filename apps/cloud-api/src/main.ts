// MUST be the first import — see src/tracing.ts for why (OTel auto-
// instrumentation has to patch http/express/pg before those modules are
// first required by anything else, including AppModule below).
import { shutdownTracing } from './tracing';
import { installGracefulShutdown } from './graceful-shutdown';

// ADR-0022's resolveRequiredSecrets() (below) reads process.env.DATABASE_URL
// etc. BEFORE NestFactory.create(AppModule) ever runs — which is also when
// ConfigModule.forRoot's `envFilePath: ['.env.local', '.env']` (app.module.ts)
// would otherwise load those files via dotenv. Without this, a plain local
// .env with DATABASE_URL in it is invisible to resolveRequiredSecrets(),
// which then refuses to start with "required secret(s) missing: DATABASE_URL"
// even though the file is right there — this loads the same two files, in
// the same precedence order, before that check runs. `override: false`
// matches dotenv's own default and ConfigModule's: a real environment
// variable already set (CI, a container's env) always wins over the file.
// dotenv never overwrites a key process.env already has, so load order IS
// precedence order: .env.local first (so it wins), matching envFilePath's
// own array order in app.module.ts.
import { config as loadDotenv } from 'dotenv';
loadDotenv({ path: '.env.local' });
loadDotenv({ path: '.env' });

import helmet from 'helmet';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { WsAdapter } from '@nestjs/platform-ws';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response, NextFunction } from 'express';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { createNestLogger } from './common/logging';
import { crashIngestBodyLimit } from './common/middleware/crash-ingest-body-limit.middleware';
import { resolveUploadsDir } from './modules/storage/uploads-dir';
import { resolveRequiredSecrets } from './bootstrap/resolve-secrets';
import { applyTrustProxy } from './common/trust-proxy';
import { GLOBAL_PREFIX, GLOBAL_PREFIX_OPTIONS } from './common/global-prefix';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // ─── ADR-0022: resolve runtime secrets BEFORE the Nest app is constructed ──
  // ConfigModule.forRoot's `validate` (app.module.ts) runs during
  // NestFactory.create() and reads straight from process.env, so the values
  // fetched here must be merged into process.env strictly before that call —
  // this is the SAME reason the OTel `./tracing` import above must be first
  // (a downstream consumer reads process.env before this function's own body
  // would otherwise get a chance to populate it). The existing Zod-backed
  // config.schema.ts stays the single source of truth for shape; this step
  // only decides WHERE the values come from before that validation runs.
  await resolveRequiredSecrets(logger);

  // rawBody: true attaches req.rawBody (Buffer) on every request alongside
  // the normal parsed req.body — needed by SubscriptionWebhookSignatureService
  // to HMAC-verify the exact bytes a webhook sender signed, not a
  // re-serialized/parsed reconstruction of them. Does not change parsing
  // behavior for any other route.
  // ─── Structured logging ──────────────────────────────────────────────────
  // Passing a LoggerService here (rather than calling app.useLogger() after
  // create) is what routes EVERY `new Logger(...)` in the app — including
  // Nest's own bootstrap/module-init lines and anything a provider logs in its
  // constructor — through pino. Handing it to NestFactory rather than
  // resolving it from the container is deliberate: providers are instantiated
  // during create(), so a container-resolved logger would arrive too late and
  // those lines would still be emitted as unparseable text.
  //
  // `logger: ['error','warn','log','debug','verbose']` is gone: it was an
  // enumeration of Nest levels that duplicated LOG_LEVEL and, as written,
  // pinned the app to verbose in every environment. Level filtering is now
  // LOG_LEVEL's job in one place (see common/logging/logger.factory.ts).
  //
  // Note: NOT combined with `bufferLogs: true`. Buffering only helps when the
  // real logger is attached later via app.useLogger(); here it is available
  // from the first line, and buffering would add a flush that must not be
  // forgotten for no benefit.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: createNestLogger(),
    rawBody: true,
  });

  const configService = app.get(ConfigService);
  const appEnv = configService.get('appEnv');
  const publicBaseUrl = configService.get('publicBaseUrl');
  const corsOrigins = configService.get<string[]>('corsOrigins') || [];

  // Believe X-Forwarded-For only when an operator states how many proxies sit in front (default 0
  // = today's behaviour). See applyTrustProxy for why this is never on by default.
  applyTrustProxy(app, configService.get<number>('trustProxyHops') ?? 0);

  // WebSocket gateways (e.g. KdsGateway, path /ws/kds) share this same HTTP
  // server/port rather than opening a separate port.
  app.useWebSocketAdapter(new WsAdapter(app));

  // ─── Security headers ────────────────────────────────────────────────────
  // This is a JSON API, not a browser app, so the useful subset of helmet is
  // much narrower than a web-app configuration and most of the defaults are
  // switched OFF here on purpose. Registered before the routes (including
  // Swagger below) so it covers every response, error responses included.
  //
  // Note this does NOT cover the KdsGateway WebSocket at /ws/kds: Express
  // middleware never runs for an HTTP `upgrade`. Header hardening is not the
  // mitigation for the token-in-query-string issue there.
  //
  // ENABLED, and why each one earns its place on an API:
  //   • X-Content-Type-Options: nosniff — the one unambiguously valuable
  //     header here. Stops a browser content-sniffing a JSON response body
  //     (which contains attacker-influenced strings) into HTML or a script and
  //     executing it. Cheap, no downside.
  //   • X-Frame-Options: DENY + frame-ancestors 'none' — nothing this API
  //     returns should ever be framed, and /api/docs in particular must not be.
  //   • Referrer-Policy: no-referrer — API URLs carry tenant/resource ids in
  //     the path; do not leak them to third parties.
  //   • A minimal CSP of default-src/base-uri/form-action/frame-ancestors
  //     'none'. This is NOT a web-app CSP: there is no document to protect,
  //     so script-src/style-src/img-src would be noise. What it does buy is
  //     defence-in-depth for the one case where a browser DOES render an API
  //     response as a document (an error page, or a nosniff bypass) — nothing
  //     loads, nothing submits, no <base> hijack.
  //   • X-Permitted-Cross-Domain-Policies + X-DNS-Prefetch-Control +
  //     hidePoweredBy (drops the X-Powered-By: Express version banner) come
  //     from helmet's defaults and cost nothing.
  //
  // DELIBERATELY DISABLED:
  //   • hsts — TLS is terminated outside this container; the app listens on
  //     plain HTTP. RFC 6797 §7.2 makes browsers IGNORE Strict-Transport-
  //     Security received over a non-secure transport, so emitting it here
  //     would be inert theatre in the normal case. In the abnormal case it is
  //     a foot-gun: nothing is deployed yet and terminals browse the LAN by IP
  //     or .local name, and an HSTS pin (worse, with includeSubDomains)
  //     persists in the browser profile for max-age and can lock operators out
  //     of sibling plain-HTTP services with no clickthrough. Set HSTS on
  //     whatever terminates TLS, not here.
  //   • crossOriginEmbedderPolicy / crossOriginOpenerPolicy /
  //     originAgentCluster — these govern a top-level browsing context. A JSON
  //     response has none, so they are inert; COEP would additionally break
  //     the Swagger UI. Off.
  //   • crossOriginResourcePolicy is forced to 'cross-origin' rather than
  //     helmet's 'same-origin' default. pos-web, kds-web and admin-web
  //     are all served from different origins than this API
  //     (see their VITE_/NEXT_PUBLIC_ API base URLs), and CORS — configured
  //     just below from an explicit allowlist — is the control that actually
  //     gates who may read these responses.
  const swaggerEnabled = appEnv !== 'production';
  app.use(
    helmet({
      // Swagger UI (non-production only) bootstraps itself with inline script
      // and inline style, so a default-src 'none' policy would leave /api/docs
      // a blank page. Production has Swagger disabled and gets the CSP.
      contentSecurityPolicy: swaggerEnabled
        ? false
        : {
            useDefaults: false,
            directives: {
              'default-src': ["'none'"],
              'base-uri': ["'none'"],
              'form-action': ["'none'"],
              'frame-ancestors': ["'none'"],
            },
          },
      hsts: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
      originAgentCluster: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      frameguard: { action: 'deny' },
      referrerPolicy: { policy: 'no-referrer' },
    })
  );
  // helmet's CSP is skipped above while Swagger is mounted, so clickjacking
  // protection for /api/docs would be down to X-Frame-Options alone; add
  // frame-ancestors back explicitly so CSP3 browsers are covered too.
  if (swaggerEnabled) {
    app.use((_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      next();
    });
  }

  // Serves ObjectStorageService's local-disk fallback (see object-storage.service.ts) —
  // only reached when OBJECT_STORAGE_* is unset, i.e. no S3-compatible backend configured.
  // Mounted at the wire root (NOT under the api/v1 prefix below), matching the plain
  // "${publicBaseUrl}/uploads/${key}" URL that service returns.
  const uploads = resolveUploadsDir();
  if (uploads.fallbackReason) {
    logger.warn(`Uploads: ${uploads.fallbackReason}. Mount a writable volume or set UPLOADS_DIR.`);
  }
  app.useStaticAssets(uploads.dir, {
    prefix: '/uploads/',
  });
  // The same files again under the API prefix. A till or kitchen screen served by the site
  // gateway reaches the cloud only through the gateway's /api/backend proxy, which maps onto
  // /api/v1, so this is the only path by which it can fetch the restaurant logo it shows. Nothing
  // new is exposed: these are the public files already served at /uploads above.
  app.useStaticAssets(uploads.dir, {
    prefix: '/api/v1/uploads/',
  });

  // Global prefix
  // The gateway builds its update URLs as `{origin}/updates/...` (ADR-0021), with no /api/v1, so
  // the update routes stay outside the prefix; everything else keeps it.
  app.setGlobalPrefix(GLOBAL_PREFIX, GLOBAL_PREFIX_OPTIONS);

  // Enable CORS — explicit allowlist only. `origin: true` reflects any
  // request origin back as allowed, which combined with `credentials: true`
  // lets any website make credentialed cross-origin requests on behalf of a
  // logged-in user. The allowlist comes from CORS_ORIGINS (see
  // config.schema.ts); it defaults to local dev ports but MUST be set
  // explicitly in production to the real frontend origin(s).
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
    // 'Retry-After' is exposed for POST /api/v1/telemetry/crash: that route
    // is called with `credentials: 'omit'` (docs/crash-reporting.md) from a
    // different origin, and the browser hides every response header from
    // `fetch()` unless it is explicitly exposed — without this, a 429's
    // Retry-After (set by CrashThrottleGuard, see
    // modules/telemetry/crash-throttle.guard.ts) is unreadable and the
    // client's 429-is-transient retry handling has nothing to honour.
    // Global rather than route-scoped because Nest's CORS is app-wide; safe
    // to expose everywhere since it is a standard, non-sensitive header.
    exposedHeaders: ['Retry-After'],
  });
  if (appEnv === 'production' && corsOrigins.length === 0) {
    logger.warn(
      'CORS_ORIGINS is not set in production — no origins are allowed. Set CORS_ORIGINS explicitly.'
    );
  }

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    })
  );

  // Swagger/OpenAPI setup (only in non-production)
  if (appEnv !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Ugostiteljski POS API')
      .setDescription('Cloud API for Ugostiteljski POS System')
      .setVersion('0.0.1')
      .addServer(publicBaseUrl)
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
      },
    });

    logger.log(`Swagger UI available at ${publicBaseUrl}/api/docs`);
  }

  // Close the app on SIGTERM/SIGINT so OnModuleDestroy/OnApplicationShutdown hooks run (providers
  // holding real connections, e.g. BullMqNotificationQueueProvider's ioredis client, would
  // otherwise leak on every restart) and exit 0. NOT app.enableShutdownHooks(): Nest re-raises the
  // signal after the hooks, which makes the container exit 143 on every stop.
  installGracefulShutdown(app, { flush: shutdownTracing });

  // ─── Crash-ingest pre-parse body limit ───────────────────────────────────
  // Mounted directly on the Express instance via app.use(path, fn), which
  // registers synchronously, right here — strictly BEFORE Nest's own default
  // body parser, which is not registered until app.init() runs inside
  // app.listen() below. See
  // common/middleware/crash-ingest-body-limit.middleware.ts's header comment
  // for the full reasoning (this is PLAN.md B2/R2's "mount a dedicated body
  // parser ahead of Nest's for this one path" requirement). The literal path
  // duplicates 'api/v1' (the global prefix set above) because app.use()
  // matches the real wire path, not Nest's route-registration prefix.
  // Does NOT touch the signed-webhook route's rawBody handling — this only
  // intercepts one specific path.
  app.use('/api/v1/telemetry/crash', crashIngestBodyLimit());

  const port = configService.get('port') || 3000;
  await app.listen(port);

  logger.log(`Application running in ${appEnv} mode`);
  logger.log(`Server listening on port ${port}`);
  logger.log(`Public URL: ${publicBaseUrl}`);
}

bootstrap();
