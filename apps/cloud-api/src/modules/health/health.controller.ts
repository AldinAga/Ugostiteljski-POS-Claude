import { Controller, Get, Logger, OnModuleInit } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { MetricsService } from '../metrics/metrics.service';

@ApiTags('health')
@Controller('health')
@SkipTenancy()
@SkipAuth()
export class HealthController implements OnModuleInit {
  private readonly logger = new Logger('Health');
  private pool?: Pool;

  constructor(
    private readonly configService: ConfigService,
    private readonly metrics: MetricsService
  ) {}

  onModuleInit() {
    const databaseUrl = this.configService.get<string>('database.url');
    if (databaseUrl) {
      this.pool = new Pool({ connectionString: databaseUrl });
    }
  }

  @Get('live')
  @ApiOperation({ summary: 'Liveness probe - process is running' })
  live() {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe - service is ready to serve traffic' })
  async ready() {
    const checks: Record<string, string> = {};

    // Database check
    if (this.pool) {
      try {
        await this.pool.query('SELECT 1');
        checks.database = 'ok';
      } catch (err) {
        checks.database = 'error';
        // Nest's contract is `error(message, stack?: string, context?: string)`
        // — the second argument is a string STACK TRACE. This used to pass the
        // caught Error object there (silenced with `as any`), which stringified
        // it into the stack slot: the real stack was never captured and the
        // driver's error rendered as `[object Object]`, leaving a readiness
        // failure with no diagnosable cause. Pass the Error itself so
        // PinoLoggerService serializes it into `err` with type/message/stack.
        this.logger.error(
          'Database readiness check failed',
          err instanceof Error ? err : new Error(String(err))
        );
      }
    } else {
      checks.database = 'not_configured';
    }

    const ready = Object.values(checks).every((status) => status === 'ok');

    for (const [check, status] of Object.entries(checks)) {
      this.metrics.setHealthStatus(check, status === 'ok');
    }

    return {
      status: ready ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      checks,
    };
  }

  @Get('build-info')
  @ApiOperation({ summary: 'Build information' })
  buildInfo() {
    return {
      version: this.configService.get('build.version'),
      commit: this.configService.get('build.commit'),
      timestamp: this.configService.get('build.timestamp'),
      appEnv: this.configService.get('appEnv'),
    };
  }
}
