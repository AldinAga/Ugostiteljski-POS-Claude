import { Module } from '@nestjs/common';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { PlatformController } from './platform.controller';
import { CentralPlatformController } from './central-platform.controller';
import { TenantPlatformController } from './tenant-platform.controller';
import { PlatformService } from './platform.service';

@Module({
  imports: [CentralAuthModule],
  controllers: [PlatformController, CentralPlatformController, TenantPlatformController],
  providers: [PlatformService],
})
export class PlatformModule {}
