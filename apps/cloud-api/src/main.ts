// MUST be the first import — see src/tracing.ts for why (OTel auto-
// instrumentation has to patch http/express/pg before those modules are
// first required by anything else, including AppModule below).
import './tracing';

import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { WsAdapter } from '@nestjs/platform-ws';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // rawBody: true attaches req.rawBody (Buffer) on every request alongside
  // the normal parsed req.body — needed by SubscriptionWebhookSignatureService
  // to HMAC-verify the exact bytes a webhook sender signed, not a
  // re-serialized/parsed reconstruction of them. Does not change parsing
  // behavior for any other route.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log', 'debug', 'verbose'],
    rawBody: true,
  });

  const configService = app.get(ConfigService);
  const appEnv = configService.get('appEnv');
  const publicBaseUrl = configService.get('publicBaseUrl');
  const corsOrigins = configService.get<string[]>('corsOrigins') || [];

  // WebSocket gateways (e.g. KdsGateway, path /ws/kds) share this same HTTP
  // server/port rather than opening a separate port.
  app.useWebSocketAdapter(new WsAdapter(app));

  // Global prefix
  app.setGlobalPrefix('api/v1');

  // Enable CORS — explicit allowlist only. `origin: true` reflects any
  // request origin back as allowed, which combined with `credentials: true`
  // lets any website make credentialed cross-origin requests on behalf of a
  // logged-in user. The allowlist comes from CORS_ORIGINS (see
  // config.schema.ts); it defaults to local dev ports but MUST be set
  // explicitly in production to the real frontend origin(s).
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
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

  // Required for OnModuleDestroy/OnApplicationShutdown hooks to run on
  // SIGTERM/SIGINT (rolling deploys). Without this, providers holding real
  // connections — e.g. BullMqNotificationQueueProvider's ioredis client —
  // are never closed and leak on every restart.
  app.enableShutdownHooks();

  const port = configService.get('port') || 3000;
  await app.listen(port);

  logger.log(`Application running in ${appEnv} mode`);
  logger.log(`Server listening on port ${port}`);
  logger.log(`Public URL: ${publicBaseUrl}`);
}

bootstrap();
