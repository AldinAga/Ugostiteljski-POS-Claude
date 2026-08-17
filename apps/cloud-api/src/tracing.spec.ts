describe('tracing bootstrap (src/tracing.ts)', () => {
  const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  afterEach(() => {
    if (originalEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalEndpoint;
    }
    jest.resetModules();
  });

  it('is a clean no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset: no SDK constructed, no crash', async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    jest.resetModules();

    // Importing must not throw and must not attempt any network connection —
    // this is what matters in an environment with no live OTLP collector.
    const mod = await import('./tracing');

    expect(mod.otelSdk).toBeUndefined();
  });

  it('constructs (but does not require network availability to construct) an SDK when the endpoint is set', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318';
    jest.resetModules();

    const mod = await import('./tracing');

    expect(mod.otelSdk).toBeDefined();

    // Clean up: shut down the SDK we just started so it doesn't leak
    // handles/timers into the rest of the Jest run.
    await mod.otelSdk?.shutdown().catch(() => undefined);
  });
});
