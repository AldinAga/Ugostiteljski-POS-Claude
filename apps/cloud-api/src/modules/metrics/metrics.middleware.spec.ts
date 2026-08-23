import { EventEmitter } from 'node:events';
import { MetricsMiddleware } from './metrics.middleware';
import { MetricsService } from './metrics.service';

function mockResponse(statusCode = 200) {
  const res = new EventEmitter() as any;
  res.statusCode = statusCode;
  return res;
}

describe('MetricsMiddleware', () => {
  it('records an http_request_duration_seconds sample on response finish, using the matched route pattern', async () => {
    const metricsService = new MetricsService();
    const middleware = new MetricsMiddleware(metricsService);

    const req: any = { method: 'GET', baseUrl: '', route: { path: '/orders/:id' } };
    const res = mockResponse(200);
    const next = jest.fn();

    middleware.use(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);

    res.emit('finish');

    const text = await metricsService.getMetricsText();
    expect(text).toMatch(
      /http_request_duration_seconds_count\{method="GET",route="\/orders\/:id",status_code="200"\} 1/
    );
  });

  it('falls back to "unmatched" when no route matched (e.g. a 404)', async () => {
    const metricsService = new MetricsService();
    const middleware = new MetricsMiddleware(metricsService);

    const req: any = { method: 'GET', baseUrl: '', route: undefined };
    const res = mockResponse(404);
    const next = jest.fn();

    middleware.use(req, res, next);
    res.emit('finish');

    const text = await metricsService.getMetricsText();
    expect(text).toMatch(
      /http_request_duration_seconds_count\{method="GET",route="unmatched",status_code="404"\} 1/
    );
  });
});
