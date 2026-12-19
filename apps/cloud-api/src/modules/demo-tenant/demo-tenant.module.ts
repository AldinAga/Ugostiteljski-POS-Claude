import { Module } from '@nestjs/common';
import { DEMO_ADMIN_TOKEN, DemoTenantController } from './demo-tenant.controller';
import { DemoTenantService } from './demo-tenant.service';

/**
 * Demo restorani preko HTTP-a, samo za server-to-server pozive Centralnog admina
 * (internal/demo-tenants, INTERNAL_JOB_TOKEN). Skripta db:seed:demo koristi isti servis.
 */
@Module({
  controllers: [DemoTenantController],
  providers: [
    DemoTenantService,
    { provide: DEMO_ADMIN_TOKEN, useFactory: () => process.env.INTERNAL_JOB_TOKEN ?? '' },
  ],
  exports: [DemoTenantService],
})
export class DemoTenantModule {}
