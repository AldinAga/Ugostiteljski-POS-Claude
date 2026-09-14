import { Module } from '@nestjs/common';
import { ShiftController } from './shift.controller';
import { ShiftRosterController } from './shift-roster.controller';
import { ShiftService } from './shift.service';
import { RosterService } from './shift-roster.service';
import { ShiftReportingService } from './shift-reporting.service';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';

// AuthModule is imported for RbacService, used by ShiftRosterController to
// resolve the roster.view-vs-self-scoped shape of GET /roster (see that
// controller's doc comment — @RequirePermission has no "or owns the row"
// escape hatch in this codebase). NotificationsModule only imports
// ConfigModule and does not import ShiftsModule (directly or transitively),
// same as PaymentsModule's own import of it — a plain DAG edge, no
// forwardRef() needed.
@Module({
  imports: [AuthModule, NotificationsModule],
  controllers: [ShiftController, ShiftRosterController],
  providers: [ShiftService, RosterService, ShiftReportingService],
  exports: [ShiftService, RosterService, ShiftReportingService],
})
export class ShiftsModule {}
