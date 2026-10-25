import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { AnnounceGatewayDto, LocateDto, SelectCandidateDto, WhereDto } from './locate.dto';
import { LocateService } from './locate.service';

/**
 * How a device that holds only a code (or a locator token) finds its gateway on the LAN. All
 * three routes are public: the caller has no session yet, so there is no tenant to scope by.
 * What protects them is that locate answers only for a live code and every miss looks the same.
 * The throttles are per IP (the global per-IP limit, tightened per route) because there is no
 * authenticated principal to key on, and a header must never be a throttle key.
 */
@ApiTags('onboarding')
@Controller('onboarding')
// tenancy is a core module, always on, and these routes are @SkipAuth so ModuleGuard returns
// before it looks at a licence; the marker keeps module-marker-coverage.spec.ts honest.
@RequireModule('tenancy')
export class LocateController {
  constructor(private readonly locateService: LocateService) {}

  @Post('locate')
  @SkipAuth()
  @SkipTenancy()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Find the gateway for a code. Never consumes the code.' })
  locate(@Body() body: LocateDto, @Req() request: any) {
    return this.locateService.locate(body.code, request.ip);
  }

  @Post('locate/select')
  @SkipAuth()
  @SkipTenancy()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record which announced gateway the operator picked for a link code' })
  select(@Body() body: SelectCandidateDto, @Req() request: any) {
    return this.locateService.selectCandidate(body.code, body.announceId, request.ip);
  }

  @Post('gateways/announce')
  @SkipAuth()
  @SkipTenancy()
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'An unlinked gateway announces its LAN address' })
  announce(@Body() body: AnnounceGatewayDto, @Req() request: any) {
    return this.locateService.announce(body, request.ip);
  }

  @Post('devices/where')
  @SkipAuth()
  @SkipTenancy()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'A paired terminal asks for its gateway current LAN address' })
  where(@Body() body: WhereDto) {
    return this.locateService.where(body.locatorToken);
  }
}
