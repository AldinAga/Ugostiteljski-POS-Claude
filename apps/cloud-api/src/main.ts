import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log', 'debug', 'verbose'],
  });

  const configService = app.get(ConfigService);
  const appEnv = configService.get('appEnv');
  const publicBaseUrl = configService.get('publicBaseUrl');

  // WebSocket gateways (e.g. KdsGateway, path /ws/kds) share this same HTTP
  // server/port rather than opening a separate port.
  app.useWebSocketAdapter(new WsAdapter(app));

  // Global prefix
  app.setGlobalPrefix('api/v1');

  // Enable CORS
  app.enableCors({
    origin: true,
    credentials: true,
  });

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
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

  const port = configService.get('port') || 3000;
  await app.listen(port);

  logger.log(`Application running in ${appEnv} mode`);
  logger.log(`Server listening on port ${port}`);
  logger.log(`Public URL: ${publicBaseUrl}`);
}

bootstrap();
