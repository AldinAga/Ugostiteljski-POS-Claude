import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { TenantMiddleware } from './tenant.middleware';
import { TenantService } from './tenant.service';
import { TenantController } from './tenant.controller';
import { LegalEntityService } from './legal-entity.service';
import { LegalEntityController } from './legal-entity.controller';
import { LocationService } from './location.service';
import { LocationController } from './location.controller';
import { AreaService } from './area.service';
import { AreaController } from './area.controller';
import { TableService } from './table.service';
import { TableController } from './table.controller';

@Module({
  providers: [
    TenantService,
    LegalEntityService,
    LocationService,
    AreaService,
    TableService,
  ],
  controllers: [
    TenantController,
    LegalEntityController,
    LocationController,
    AreaController,
    TableController,
  ],
  exports: [
    TenantService,
    LegalEntityService,
    LocationService,
    AreaService,
    TableService,
  ],
})
export class TenantModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TenantMiddleware).forRoutes('*');
  }
}