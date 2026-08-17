import { Body, Controller, Headers, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SyncService } from './sync.service';
import { SyncEventDto } from './sync.dto';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';

/**
 * Cloud-side endpoint the Site Gateway's outbox worker delivers to
 * (Phase 0 §24 Gateway -> Cloud sync). Same trust model as EntitlementController's
 * `GET /entitlements/current/:tenantId`: the Gateway does not hold a human JWT, so
 * this route is `@SkipAuth()`-marked pending the per-device credential work tracked
 * for Gateway<->Cloud auth (Phase 0 §34).
 */
@ApiTags('sync')
@Controller('sync')
export class SyncController {
  constructor(private readonly syncService: SyncService) {}

  @Post('events')
  @SkipAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Idempotently ingest one outbox event from a Site Gateway' })
  @ApiResponse({ status: 200, description: 'Accepted (first delivery) or duplicate (replay, still 200)' })
  async ingestEvent(@Body() dto: SyncEventDto, @Headers('x-tenant-id') tenantIdHeader?: string) {
    return this.syncService.ingestEvent(tenantIdHeader, dto);
  }
}
