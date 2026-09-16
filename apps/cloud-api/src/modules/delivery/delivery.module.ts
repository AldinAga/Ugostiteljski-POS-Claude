import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { DeliveryController } from './delivery.controller';
import { DeliveryService } from './delivery.service';
import { WoltDeliveryProvider } from './providers/wolt.provider';
import { GlovoDeliveryProvider } from './providers/glovo.provider';

@Module({
  imports: [OrdersModule],
  controllers: [DeliveryController],
  providers: [DeliveryService, WoltDeliveryProvider, GlovoDeliveryProvider],
})
export class DeliveryModule {}
