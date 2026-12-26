import { Module } from '@nestjs/common';
import { LicenceStateService } from './licence-state.service';
import { LicenceStatusController } from './licence-status.controller';
import { LicenceStatusService } from './licence-status.service';

/** DRIZZLE_DB comes from the global DatabaseModule. LicenceGuard itself is registered in AppModule. */
@Module({
  controllers: [LicenceStatusController],
  providers: [LicenceStateService, LicenceStatusService],
  exports: [LicenceStateService],
})
export class LicenceModule {}
