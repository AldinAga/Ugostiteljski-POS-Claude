import { Module } from '@nestjs/common';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import { KdsModule } from '../kds/kds.module';

/**
 * Imports `KdsModule` (not just `KdsEventsService` as a bare provider) so
 * `OrderService`'s injected `KdsEventsService` resolves to the SAME
 * singleton `KdsGateway` subscribes to — see the cancel/quantity-change
 * delta-event comment on `OrderService` for why that matters (a
 * module-local `KdsEventsService` provider here would be a second,
 * unconnected emitter that no WS gateway ever listens to).
 */
@Module({
  imports: [KdsModule],
  controllers: [OrderController],
  providers: [OrderService],
  exports: [OrderService],
})
export class OrdersModule {}
