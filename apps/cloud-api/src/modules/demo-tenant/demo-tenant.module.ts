import { Logger, Module } from '@nestjs/common';
import { DEMO_ADMIN_TOKEN, DemoTenantController } from './demo-tenant.controller';
import { MIN_DEMO_ADMIN_TOKEN_LENGTH, usableDemoAdminToken } from './demo-config';
import { DemoTenantService } from './demo-tenant.service';

/**
 * Demo restorani preko HTTP-a, samo server-to-server (BFF Centralnog admina, token nikad u
 * browser): internal/demo-tenants, token DEMO_ADMIN_TOKEN. Skripta db:seed:demo koristi isti servis.
 */
@Module({
  controllers: [DemoTenantController],
  providers: [
    DemoTenantService,
    {
      provide: DEMO_ADMIN_TOKEN,
      useFactory: () => {
        const raw = process.env.DEMO_ADMIN_TOKEN;
        const token = usableDemoAdminToken(raw);
        if (!token) {
          new Logger('DemoTenantModule').warn(
            `DEMO_ADMIN_TOKEN ${raw ? `je kraći od ${MIN_DEMO_ADMIN_TOKEN_LENGTH} znakova` : 'nije podešen'}: internal/demo-tenants odgovara 503.`
          );
        }
        return token;
      },
    },
  ],
  exports: [DemoTenantService],
})
export class DemoTenantModule {}
