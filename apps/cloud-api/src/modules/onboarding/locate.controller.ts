import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { SkipAudit } from '../audit/audit.decorator';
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

  // Authenticated, unlike the rest of this controller: picking a gateway for a code is something
  // the restaurant's manager does from the admin session, never something an anonymous caller on
  // the LAN may do (it would let them choose which announcement a victim's code is bound to).
  @Post('locate/select')
  @RequirePermission('settings.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record which announced gateway the operator picked for a link code' })
  select(@Body() body: SelectCandidateDto, @Req() request: any) {
    // The caller's address plays no part: the announcements are matched on the address locate
    // recorded on the code, so an owner away from the restaurant can pick too.
    return this.locateService.selectCandidate(body.code, body.announceId, request.tenantId);
  }

  // Authenticated twin of locate for the wizard's OWN code: same candidates, but matched on the
  // address locate recorded on the code rather than on the caller. Polled every few seconds while
  // the code waits, so the limit is higher than locate's.
  @Post('locate/candidates')
  @RequirePermission('settings.manage')
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Announced gateways offered for the wizard link code, wherever the owner is',
  })
  candidates(@Body() body: LocateDto, @Req() request: any) {
    return this.locateService.candidatesForCode(body.code, request.tenantId);
  }

  @Post('gateways/announce')
  @SkipAuth()
  @SkipTenancy()
  // The response carries the claim code and, on the first announce, the announcement secret; the
  // interceptor would store both in audit_logs.after. The route has no tenant to audit under.
  @SkipAudit()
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
