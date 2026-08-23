import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  let service: MetricsService;

  beforeEach(() => {
    service = new MetricsService();
  });

  it('exposes real Prometheus text-exposition format, including default process metrics', async () => {
    const text = await service.getMetricsText();

    // Real prom-client output, not a stub: HELP/TYPE lines + at least one
    // default Node.js process metric (collectDefaultMetrics()).
    expect(text).toContain('# HELP');
    expect(text).toContain('# TYPE');
    expect(text).toMatch(/process_cpu_user_seconds_total|nodejs_eventloop_lag_seconds/);
  });

  it('reports the Prometheus registry content type', () => {
    expect(service.contentType).toContain('text/plain');
  });

  it('records an HTTP request duration sample that shows up in the scrape output', async () => {
    service.observeHttpRequest('GET', '/orders/:id', 200, 0.042);

    const text = await service.getMetricsText();

    expect(text).toContain('http_request_duration_seconds');
    expect(text).toMatch(
      /http_request_duration_seconds_count\{method="GET",route="\/orders\/:id",status_code="200"\} 1/
    );
  });

  it('records an idempotency-key replay hit', async () => {
    service.recordIdempotencyReplay('create_order');

    const text = await service.getMetricsText();

    expect(text).toMatch(/idempotency_key_replay_total\{command_type="create_order"\} 1/);
  });

  it('falls back to "unknown" command_type when none is provided', async () => {
    service.recordIdempotencyReplay(undefined);

    const text = await service.getMetricsText();

    expect(text).toMatch(/idempotency_key_replay_total\{command_type="unknown"\} 1/);
  });

  it('records an auth failure labeled by guard and reason', async () => {
    service.recordAuthFailure('jwt', 'invalid_token');

    const text = await service.getMetricsText();

    expect(text).toMatch(/auth_failures_total\{guard="jwt",reason="invalid_token"\} 1/);
  });

  it('sets a health-check gauge to 1 when passing and 0 when failing, per check', async () => {
    service.setHealthStatus('database', true);

    let text = await service.getMetricsText();
    expect(text).toMatch(/ugpos_health_status\{check="database"\} 1/);

    service.setHealthStatus('database', false);

    text = await service.getMetricsText();
    expect(text).toMatch(/ugpos_health_status\{check="database"\} 0/);
  });
});
