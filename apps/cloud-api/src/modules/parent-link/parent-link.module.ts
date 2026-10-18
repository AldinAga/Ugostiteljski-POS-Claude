import { Module } from '@nestjs/common';
import { HttpParentLinkClient, ParentLinkClient } from './parent-link.client';
import { assertParentLinkConfig } from './parent-link.config';
import { ParentLinkJobsController, PARENT_LINK_JOB_TOKEN } from './parent-link-jobs.controller';
import { ParentSyncService } from './parent-sync.service';
import { TenantProvisioningService } from './tenant-provisioning.service';

/**
 * Link to the parent (Centralni admin). The client is `null` unless both CENTRAL_ADMIN_URL and
 * CENTRAL_ADMIN_SERVICE_TOKEN are set; ParentSyncService then logs once that the link is not
 * configured and does nothing, instead of pretending to have synced.
 */
@Module({
  controllers: [ParentLinkJobsController],
  providers: [
    {
      provide: ParentLinkClient,
      useFactory: () => {
        const url = process.env.CENTRAL_ADMIN_URL;
        const token = process.env.CENTRAL_ADMIN_SERVICE_TOKEN;
        // Throws, so a bad transport stops the boot instead of surfacing as failed jobs later.
        assertParentLinkConfig(process.env);
        return url && token ? new HttpParentLinkClient(url, token) : null;
      },
    },
    { provide: PARENT_LINK_JOB_TOKEN, useFactory: () => process.env.INTERNAL_JOB_TOKEN ?? '' },
    TenantProvisioningService,
    ParentSyncService,
  ],
  exports: [ParentLinkClient, ParentSyncService, TenantProvisioningService],
})
export class ParentLinkModule {}
