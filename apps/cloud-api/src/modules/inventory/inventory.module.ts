import { Module } from '@nestjs/common';
import { InventoryService } from './inventory.service';
import { InventoryController } from './inventory.controller';
import { NotificationsModule } from '../notifications/notifications.module';

// NotificationsModule only imports ConfigModule (see notifications.module.ts)
// — it does not import InventoryModule (directly or transitively) — so this
// import is a plain DAG edge, not a cycle; no forwardRef() needed.
@Module({
  imports: [NotificationsModule],
  providers: [InventoryService],
  controllers: [InventoryController],
  exports: [InventoryService],
})
export class InventoryModule {}
