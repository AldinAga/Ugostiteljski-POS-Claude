// Child process for graceful-shutdown.process.spec.ts: a real Nest app that prints READY and then
// waits for a signal. argv[2] picks the shutdown wiring.
import 'reflect-metadata';
import { Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { installGracefulShutdown } from '../../src/graceful-shutdown';

@Injectable()
class Closable implements OnModuleDestroy {
  onModuleDestroy() {
    // The proof that the lifecycle hooks still run on the way out.
    console.log('HOOK_RAN');
  }
}

@Module({ providers: [Closable] })
class ChildModule {}

async function main() {
  const mode = process.argv[2];
  const app = await NestFactory.create(ChildModule, { logger: false });
  if (mode === 'legacy') app.enableShutdownHooks();
  else if (mode === 'hang') {
    app.close = () => new Promise<void>(() => undefined);
    installGracefulShutdown(app, { timeoutMs: 300 });
  } else installGracefulShutdown(app);
  await app.listen(0);
  console.log('READY');
}

void main();
