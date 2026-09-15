import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GuestController } from './guest.controller';
import { GuestService } from './guest.service';
import { GuestQrTokenService } from '../../common/guest-qr-token.service';

@Module({
  imports: [AuthModule],
  controllers: [GuestController],
  providers: [GuestService, GuestQrTokenService],
})
export class GuestModule {}
