import { Module } from '@nestjs/common';
import { SyncService } from './sync.service';
import { SyncController } from './sync.controller';
import { SyncDeviceAuthGuard } from './sync-device-auth.guard';
import { OrderAdoptionService } from './order-adoption.service';
import { OrdersModule } from '../orders/orders.module';
import { PaymentsModule } from '../payments/payments.module';
// DevicesModule (not a parallel credential store) is what makes /sync/events
// authenticable by the delivering gateway's real device credential — see
// SyncDeviceAuthGuard.
import { DevicesModule } from '../devices/devices.module';
// RbacService: offline voids are re-checked against the named employee's permissions.
import { AuthModule } from '../auth/auth.module';
// FiscalMirrorService: fiscal.document.* events are mirrored into fiscal_documents.
import { FiscalModule } from '../fiscal/fiscal.module';

// KdsService: kds.item.bumped.offline applies the real bump.
import { KdsModule } from '../kds/kds.module';
import { KdsOfflineSyncService } from './kds-offline-sync.service';
// LicenceStateService: a blocked licence holds an offline KDS bump instead of dropping it.
import { LicenceModule } from '../licence/licence.module';
@Module({
  imports: [
    OrdersModule,
    PaymentsModule,
    DevicesModule,
    AuthModule,
    FiscalModule,
    KdsModule,
    LicenceModule,
  ],
  providers: [SyncService, SyncDeviceAuthGuard, OrderAdoptionService, KdsOfflineSyncService],
  controllers: [SyncController],
  exports: [SyncService],
})
export class SyncModule {}
