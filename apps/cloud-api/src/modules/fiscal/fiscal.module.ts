import { Module } from '@nestjs/common';
import { FiscalMirrorService } from './fiscal-mirror.service';
import { FiscalSettingsService } from './fiscal-settings.service';
import {
  FiscalSettingsController,
  FiscalSettingsGatewayController,
} from './fiscal-settings.controller';
import { DevicesModule } from '../devices/devices.module';
import { AuditModule } from '../audit/audit.module';
import { InventoryModule } from '../inventory/inventory.module';

// DRIZZLE_DB comes from the global DatabaseModule. SyncModule feeds the mirror; the analytics
// read endpoints query the table through AnalyticsService, so only the writer is exported.
// DevicesModule supplies the gateway credential guard of the settings pull routes.
@Module({
  imports: [DevicesModule, AuditModule, InventoryModule],
  controllers: [FiscalSettingsController, FiscalSettingsGatewayController],
  providers: [FiscalMirrorService, FiscalSettingsService],
  exports: [FiscalMirrorService],
})
export class FiscalModule {}
