import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { tenantOf } from '../../common/tenant/tenant-of';
import { DeliverySettingsService } from './delivery-settings.service';
import { UpsertDeliverySettingsDto } from './delivery-settings.dto';

/**
 * Tenant-scoped (normal TenancyGuard applies — no @SkipTenancy). Lets a restaurant owner
 * enter their own Wolt/Glovo credentials through admin-web's Settings page instead of a
 * .env file, since every tenant has its own partner contract with each platform. Contrast
 * with DeliveryController (delivery.controller.ts), which is the one deliberately public,
 * @SkipTenancy/@SkipAuth route in this module — that route receives the platform's webhook,
 * this one lets the tenant manage what that webhook gets verified against.
 */
@ApiTags('delivery')
@Controller('delivery/settings')
@RequireModule('delivery')
export class DeliverySettingsController {
  constructor(private readonly deliverySettingsService: DeliverySettingsService) {}

  @Get()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'List this tenant delivery-platform settings (secrets never returned)' })
  @ApiResponse({ status: 200, description: 'Per-location Wolt/Glovo configuration status' })
  async list(@Req() request: any) {
    return this.deliverySettingsService.list(tenantOf(request));
  }

  @RejectApiKey() // writes platform credentials and the webhook secret
  @Put()
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Create/update this tenant delivery-platform settings for one location+platform',
  })
  @ApiResponse({ status: 200, description: 'Settings saved' })
  async upsert(@Req() request: any, @Body() data: UpsertDeliverySettingsDto) {
    return this.deliverySettingsService.upsert(data, tenantOf(request));
  }
}
