import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { DeliveryController } from './delivery.controller';
import { DeliverySettingsController } from './delivery-settings.controller';
import { DeliveryService } from './delivery.service';
import { DeliverySettingsService } from './delivery-settings.service';
import { DeliverySecretEncryptionService } from './delivery-secret-encryption.service';
import { WoltDeliveryProvider } from './providers/wolt.provider';
import { GlovoDeliveryProvider } from './providers/glovo.provider';

@Module({
  imports: [OrdersModule],
  controllers: [DeliveryController, DeliverySettingsController],
  providers: [
    DeliveryService,
    DeliverySettingsService,
    DeliverySecretEncryptionService,
    WoltDeliveryProvider,
    GlovoDeliveryProvider,
  ],
})
export class DeliveryModule {}
