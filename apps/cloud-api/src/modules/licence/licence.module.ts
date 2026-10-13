import { Module } from '@nestjs/common';
import { LicenceStateService } from './licence-state.service';

/** DRIZZLE_DB comes from the global DatabaseModule. LicenceGuard itself is registered in AppModule. */
@Module({
  providers: [LicenceStateService],
  exports: [LicenceStateService],
})
export class LicenceModule {}
