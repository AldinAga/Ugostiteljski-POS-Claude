import { Module } from '@nestjs/common';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { InventoryModule } from '../inventory/inventory.module';

// NotificationsModule only imports ConfigModule (see notifications.module.ts)
// — it does not import PaymentsModule (directly or transitively) — so this
// import is a plain DAG edge, not a cycle; no forwardRef() needed. Same for
// InventoryModule, which only imports NotificationsModule.
@Module({
  imports: [NotificationsModule, InventoryModule],
  controllers: [PaymentController],
  providers: [PaymentService],
  exports: [PaymentService],
})
export class PaymentsModule {}
