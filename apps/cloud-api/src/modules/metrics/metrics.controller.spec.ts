import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

describe('MetricsController', () => {
  it('GET /metrics returns real Prometheus text with the correct content type', async () => {
    const metricsService = new MetricsService();
    metricsService.observeHttpRequest('GET', '/health/live', 200, 0.001);
    const controller = new MetricsController(metricsService);

    const res: any = {
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name] = value;
      },
      send: jest.fn(),
    };

    await controller.metrics(res);

    expect(res.headers['Content-Type']).toContain('text/plain');
    expect(res.send).toHaveBeenCalledTimes(1);
    const body = res.send.mock.calls[0][0] as string;
    expect(body).toContain('# HELP http_request_duration_seconds');
    expect(body).toContain('http_request_duration_seconds_bucket');
  });
});
