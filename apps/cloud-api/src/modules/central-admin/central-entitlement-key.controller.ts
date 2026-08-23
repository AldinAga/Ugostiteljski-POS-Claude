import { Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralEntitlementKeyService } from './central-entitlement-key.service';

/**
 * `/central/entitlement-keys` — central-admin only. Operator-driven key-rotation
 * surface for entitlement_public_keys (docs/architecture/entitlement-architecture.md
 * §4). This is an operator action, not something any tenant or tenant employee can
 * ever reach — same guard bypass pattern as the rest of CentralAdminModule
 * (@SkipTenancy()+@SkipAuth() then @UseGuards(CentralAuthGuard)).
 */
@ApiTags('central-entitlement-keys')
@Controller('central/entitlement-keys')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralEntitlementKeyController {
  constructor(private readonly keyService: CentralEntitlementKeyService) {}

  @Get()
  @ApiOperation({
    summary:
      'List all entitlement public keys (trust store), newest first. Never includes private key material.',
  })
  @ApiResponse({ status: 200, description: 'Key list' })
  async list() {
    return this.keyService.list();
  }

  @Post('rotate')
  @ApiOperation({
    summary:
      'Generate a new Ed25519 keypair, register the public half as an active trust-store ' +
      'entry, and return the private half ONCE. The private key is never stored server-side ' +
      '— capture this response now, it cannot be retrieved again.',
  })
  @ApiResponse({
    status: 201,
    description: 'New key generated; response includes the one-time private key',
  })
  async rotate() {
    return this.keyService.rotate();
  }

  @Post(':keyId/retire')
  @ApiOperation({
    summary:
      'Deactivate a key at the end of its rotation overlap window. Refuses to retire the ' +
      'currently-configured signing key (ENTITLEMENT_KEY_ID).',
  })
  @ApiResponse({ status: 200, description: 'Key retired' })
  async retire(@Param('keyId') keyId: string) {
    return this.keyService.retire(keyId);
  }
}
