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
    // Pass a closable that never settles instead of overriding app.close: NestFactory returns a
    // proxy whose assignment is not what app.close() later calls, so the override silently let the
    // real close run and the child exited 0 (CI run 51130903038). The app stays up and listening.
    installGracefulShutdown(
      { close: () => new Promise<void>(() => undefined) },
      { timeoutMs: 300 }
    );
  } else installGracefulShutdown(app);
  await app.listen(0);
  console.log('READY');
}

void main();
