import { Body, Controller, Post } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsNotEmpty, IsString } from 'class-validator';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { GuestService } from './guest.service';

class RedeemTableTokenDto {
  @IsString()
  @IsNotEmpty()
  token!: string;
}

/**
 * The ONE public route in the guest-ordering flow -- everything after this mints and returns
 * a real, scoped access token, so every other guest request (menu read, order create/add-item/
 * send) goes through the normal JwtAuthGuard -> TenancyGuard -> PermissionGuard chain
 * completely unmodified. See guest.service.ts for what that token can and can't do.
 */
@ApiTags('guest')
@Controller('guest')
@SkipTenancy()
export class GuestController {
  constructor(private readonly guestService: GuestService) {}

  @Post('session')
  @SkipAuth()
  // Generous but not unlimited: a table's QR code is scanned by real phones at a human pace,
  // never scripted, so this only needs to absorb someone mashing "refresh."
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Redeem a table QR token for a scoped guest ordering session' })
  @ApiResponse({ status: 201, description: 'Guest session issued' })
  @ApiResponse({ status: 401, description: 'Invalid QR token' })
  @ApiResponse({ status: 404, description: 'Table not found or inactive' })
  async createSession(@Body() body: RedeemTableTokenDto) {
    return this.guestService.redeemTableToken(body.token);
  }
}
