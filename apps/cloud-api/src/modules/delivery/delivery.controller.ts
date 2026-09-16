import { BadRequestException, Controller, HttpException, Param, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { DeliveryService } from './delivery.service';
import { DeliveryPlatform, DeliveryProviderError } from './delivery-provider.interface';

const KNOWN_PLATFORMS: DeliveryPlatform[] = ['wolt', 'glovo'];

/**
 * The one public route this module exposes. Neither Wolt nor Glovo can authenticate as one of
 * our own employees, so this sits outside JwtAuthGuard/TenancyGuard entirely (same shape as
 * GuestController's own single public route and EntitlementController's subscription webhook)
 * -- request authenticity is instead established by DeliveryService.handleWebhook verifying the
 * platform's own signature/header scheme before anything is trusted, and the tenant/location is
 * resolved from THAT verified payload's venue/store id, never from anything in the URL.
 */
@ApiTags('delivery')
@Controller('delivery')
@SkipTenancy()
export class DeliveryController {
  constructor(private readonly deliveryService: DeliveryService) {}

  @Post(':platform/webhook')
  @SkipAuth()
  @ApiParam({ name: 'platform', enum: KNOWN_PLATFORMS })
  @ApiOperation({
    summary: 'Wolt/Glovo order webhook. See DeliveryService.handleWebhook for the full flow.',
  })
  @ApiResponse({ status: 200, description: 'Order accepted (or already processed -- deduped)' })
  @ApiResponse({ status: 401, description: 'Webhook signature invalid' })
  @ApiResponse({ status: 404, description: 'Unknown venue/store id for this platform' })
  @ApiResponse({ status: 422, description: 'A line item could not be mapped to our catalog' })
  @ApiResponse({ status: 503, description: 'This platform is not configured for this system' })
  async webhook(@Param('platform') platform: string, @Req() req: RawBodyRequest<Request>) {
    if (!KNOWN_PLATFORMS.includes(platform as DeliveryPlatform)) {
      throw new BadRequestException(`Nepoznata platforma: ${platform}`);
    }
    try {
      const result = await this.deliveryService.handleWebhook(
        platform as DeliveryPlatform,
        req.headers,
        req.rawBody
      );
      return { received: true, orderId: result.orderId, deduped: result.deduped };
    } catch (error) {
      if (error instanceof DeliveryProviderError) {
        // Re-thrown as a real HttpException: ErrorFilter only forwards HttpException's own
        // status/message to the client, everything else becomes a generic 500 -- see its own
        // doc comment. A platform's retry logic needs the real status to decide whether
        // retrying is worth it (retryable vs not), not a blanket 500.
        throw new HttpException(error.message, error.httpStatus);
      }
      throw error;
    }
  }
}
