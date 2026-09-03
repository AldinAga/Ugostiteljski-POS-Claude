import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Headers,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { EntitlementService } from './entitlement.service';
import { SubscriptionWebhookSignatureService } from './subscription-webhook-signature.service';
import { ApiTags, ApiOperation, ApiResponse, ApiHeader } from '@nestjs/swagger';
import { VerifyEntitlementDto } from './subscription.dto';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';

@ApiTags('entitlements')
@Controller('entitlements')
export class EntitlementController {
  constructor(
    private readonly entitlementService: EntitlementService,
    private readonly webhookSignature: SubscriptionWebhookSignatureService
  ) {}

  @Get('current/:tenantId')
  @ApiOperation({
    summary: 'Get the active signed entitlement snapshot for a tenant (called by Site Gateway)',
  })
  @ApiResponse({ status: 200, description: 'Signed entitlement snapshot' })
  @ApiResponse({ status: 404, description: 'No active entitlement' })
  @SkipAuth()
  @SkipTenancy()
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
  @SkipTenancy()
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
  @ApiOperation({
    summary:
      'Subscription/billing provider webhook. No specific provider is wired into this ' +
      'codebase yet — see SubscriptionWebhookSignatureService for the generic ' +
      'HMAC-SHA256 signature scheme enforced here until a real provider is chosen.',
  })
  @ApiHeader({
    name: 'x-webhook-signature',
    required: true,
    description: 'hex(HMAC-SHA256(SUBSCRIPTION_WEBHOOK_SECRET, `${timestamp}.${rawBody}`))',
  })
  @ApiHeader({
    name: 'x-webhook-timestamp',
    required: true,
    description: 'Unix seconds the payload was signed at (replay-protection window, default 5 min)',
  })
  @ApiResponse({ status: 200, description: 'Webhook received and signature verified' })
  @ApiResponse({ status: 401, description: 'Missing/invalid signature or stale timestamp' })
  @ApiResponse({
    status: 503,
    description: 'Webhook receiver not configured (SUBSCRIPTION_WEBHOOK_SECRET unset)',
  })
  @SkipAuth()
  @SkipTenancy()
  async webhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-webhook-signature') signature: string | undefined,
    @Headers('x-webhook-timestamp') timestamp: string | undefined,
    @Body() _body: Record<string, unknown>
  ) {
    // Signature is verified BEFORE any state mutation below (there is none
    // yet — see the TODO). An invalid/missing signature or stale timestamp
    // throws (401), and an unconfigured secret throws (503); either way this
    // line never returns `{ received: true }` for an unverified request.
    this.webhookSignature.verify(req.rawBody, signature, timestamp);

    // TODO: once a real subscription/billing provider is integrated, map its
    // (now signature-verified) payload to a subscription status update here
    // (e.g. SubscriptionService.setStatus / EntitlementService.issueSnapshot).
    // No provider-specific payload shape exists yet in this codebase to map
    // from — see SubscriptionWebhookSignatureService's doc comment for why a
    // generic verifier was implemented instead of a vendor-specific one.
    return { received: true };
  }
}
