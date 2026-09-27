import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { CentralAdminModule } from '../central-admin/central-admin.module';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { DemoTenantController } from './demo-tenant.controller';
import { DemoTenantService } from './demo-tenant.service';

@Module({
  imports: [CentralAuthModule, CentralAdminModule, AuditModule],
  controllers: [DemoTenantController],
  providers: [DemoTenantService],
})
export class DemoTenantModule {}
