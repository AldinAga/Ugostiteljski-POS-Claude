import { AuthModule } from '../auth/auth.module';
import { Module } from '@nestjs/common';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import {
  GuestOrderStatusController,
  GuestOrderStatusService,
} from './guest-order-status.controller';
import { KdsModule } from '../kds/kds.module';
import { InventoryModule } from '../inventory/inventory.module';
import { PriceDifferenceController } from './price-difference.controller';
import { PriceDifferenceService } from './price-difference.service';
import { RbacService } from '../auth/rbac.service';

/**
 * Imports `KdsModule` (not just `KdsEventsService` as a bare provider) so
 * `OrderService`'s injected `KdsEventsService` resolves to the SAME
 * singleton `KdsGateway` subscribes to — see the cancel/quantity-change
 * delta-event comment on `OrderService` for why that matters (a
 * module-local `KdsEventsService` provider here would be a second,
 * unconnected emitter that no WS gateway ever listens to).
 */
@Module({
  // InventoryModule (a DAG edge: it imports only NotificationsModule) so an item
  // void that fully pays the order can consume its stock when it closes it.
  imports: [KdsModule, InventoryModule, AuthModule],
  controllers: [OrderController, GuestOrderStatusController, PriceDifferenceController],
  // RbacService is provided locally rather than by importing AuthModule: it is stateless and
  // needs only the global DRIZZLE_DB, while AuthModule registers JwtModule at import time and
  // would drag token configuration into every module (and test harness) that imports orders.
  providers: [OrderService, RbacService, GuestOrderStatusService, PriceDifferenceService],
  exports: [OrderService],
})
export class OrdersModule {}
