import { Controller, Get, Post, Param, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { EntitlementService } from './entitlement.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { VerifyEntitlementDto } from './subscription.dto';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';

@ApiTags('entitlements')
@Controller('entitlements')
export class EntitlementController {
  constructor(private readonly entitlementService: EntitlementService) {}

  @Get('current/:tenantId')
  @ApiOperation({ summary: 'Get the active signed entitlement snapshot for a tenant (called by Site Gateway)' })
  @ApiResponse({ status: 200, description: 'Signed entitlement snapshot' })
  @ApiResponse({ status: 404, description: 'No active entitlement' })
  @SkipAuth()
  async getCurrent(@Param('tenantId') tenantId: string) {
    const snapshot = await this.entitlementService.getActiveSnapshotForTenant(tenantId);
    if (!snapshot) {
      return { tenantId, snapshot: null, locked: true, reason: 'no_active_entitlement' };
    }
    return { tenantId, snapshot, locked: false };
  }

  @Get('trust-keys')
  @ApiOperation({
    summary:
      'List all currently-active entitlement public keys (trust store) for offline verifiers ' +
      'to pull. Real distribution path for key rotation — Site Gateway already polls the cloud ' +
      'API on this same REST cadence (see EntitlementService.listActivePublicKeys()). Never ' +
      'returns private key material.',
  })
  @ApiResponse({ status: 200, description: 'Active public keys' })
  @SkipAuth()
  async listTrustKeys() {
    const keys = await this.entitlementService.listActivePublicKeys();
    return { keys };
  }

  @Post('verify')
  @ApiOperation({ summary: 'Verify a signed entitlement snapshot' })
  @ApiResponse({ status: 200, description: 'Verification result' })
  async verify(@Body() body: VerifyEntitlementDto) {
    const result = await this.entitlementService.verifySnapshot(body as any);
    return result;
  }

  @Post('revoke/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke an entitlement snapshot (central admin remote control)' })
  @ApiResponse({ status: 204, description: 'Snapshot revoked' })
  async revoke(@Param('id') id: string) {
    await this.entitlementService.revokeSnapshot(id);
  }

  @Post('webhooks/subscription')
  @ApiOperation({ summary: 'Subscription provider webhook (stubbed, typed)' })
  @ApiResponse({ status: 200, description: 'Webhook received' })
  @SkipAuth()
  async webhook() {
    // TODO: verify provider signature, map to subscription status update
    return { received: true };
  }
}
