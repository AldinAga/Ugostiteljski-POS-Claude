import { Controller, Get, Res } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { MetricsService } from './metrics.service';

/**
 * GET /api/v1/metrics — Prometheus text-exposition format.
 *
 * @SkipAuth() + @SkipTenancy() like the health endpoints: Prometheus
 * scrapers don't carry tenant-employee JWTs, so this route deliberately
 * bypasses the tenant-scoped global guard chain the same way
 * HealthController does.
 *
 * This shares cloud-api's main port/prefix rather than opening a second
 * listener — see the reasoning in metrics.module.ts.
 */
@ApiTags('metrics')
@Controller('metrics')
@SkipTenancy()
@SkipAuth()
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  @Get()
  @ApiExcludeEndpoint()
  async metrics(@Res() res: Response): Promise<void> {
    res.setHeader('Content-Type', this.metricsService.contentType);
    res.send(await this.metricsService.getMetricsText());
  }
}
