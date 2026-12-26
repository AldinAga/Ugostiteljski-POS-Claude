/**
 * OpenTelemetry Node SDK bootstrap.
 *
 * GOTCHA this file exists to handle: the Node SDK's auto-instrumentation
 * patches modules (http, express, pg, ...) via require-in-the-middle hooks
 * installed when `NodeSDK#start()` runs. Those hooks only intercept modules
 * that get `require()`d *after* the hook is installed — if `pg`/`express`
 * are already loaded by the time the SDK starts (e.g. because AppModule and
 * its transitive imports pulled them in first), the hooks miss their target
 * and tracing silently produces no spans for those libraries.
 *
 * Node's CommonJS `require()` is synchronous and modules execute in the
 * order they're required. TypeScript compiles `import './tracing'` to a
 * `require('./tracing')` call in the same position, so as long as this is
 * the FIRST line of main.ts — before `import { AppModule } ...` — this
 * file's top-level code (including `sdk.start()`) runs before anything else
 * in the app is even parsed. This is the standard documented pattern for
 * bootstrapping OTel in a Node/Nest app (a dedicated tracing entrypoint
 * imported/required first), not a project-specific workaround.
 *
 * When OTEL_EXPORTER_OTLP_ENDPOINT is unset (local dev, CI, any environment
 * without a collector), this module is a clean no-op: the SDK is never
 * constructed or started, so there is no attempted network connection and
 * no behavior change.
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

export let otelSdk: NodeSDK | undefined;

const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

if (otlpEndpoint) {
  const baseUrl = otlpEndpoint.replace(/\/$/, '');

  otelSdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: 'ugostiteljski-pos-cloud-api',
      [ATTR_SERVICE_VERSION]: process.env.BUILD_VERSION || '0.0.1',
    }),
    traceExporter: new OTLPTraceExporter({
      url: `${baseUrl}/v1/traces`,
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        // Filesystem instrumentation is extremely noisy (one span per fs
        // call) and rarely useful for an API service — disable it.
        '@opentelemetry/instrumentation-fs': { enabled: false },
      }),
    ],
  });

  otelSdk.start();

  // No signal handlers here: main.ts installs the one shutdown path (graceful-shutdown.ts), which
  // calls shutdownTracing() after the app has closed so the last spans are flushed before exit.
}

export async function shutdownTracing(): Promise<void> {
  await otelSdk?.shutdown();
}
