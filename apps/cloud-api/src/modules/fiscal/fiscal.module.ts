import { Module } from '@nestjs/common';
import { FiscalMirrorService } from './fiscal-mirror.service';

// DRIZZLE_DB comes from the global DatabaseModule. SyncModule feeds the mirror; the analytics
// read endpoints query the table through AnalyticsService, so only the writer is exported.
@Module({
  providers: [FiscalMirrorService],
  exports: [FiscalMirrorService],
})
export class FiscalModule {}
