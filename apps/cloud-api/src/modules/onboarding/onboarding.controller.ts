import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { AuditService } from '../audit/audit.service';
import {
  CreateLocationDto,
  CreateStationsDto,
  CreateTablesDto,
  LoadMenuDto,
  SetOwnerPinDto,
} from './onboarding.dto';
import { FirstRunStepsService } from './first-run-steps.service';
import { LocateService } from './locate.service';
import { OnboardingService } from './onboarding.service';

/**
 * First-run wizard progress for the CALLER'S OWN tenant. `request.tenantId` comes from the
 * authenticated principal (TenancyGuard + JwtAuthGuard); no route takes a tenant from the client.
 */
@ApiTags('onboarding')
@Controller('onboarding')
// tenancy is a core module, always on: first-run setup must work before any optional module is
// licensed, so it gates on the always-present module rather than being exempt from the gate.
@RequireModule('tenancy')
export class OnboardingController {
  constructor(
    private readonly onboarding: OnboardingService,
    private readonly steps: FirstRunStepsService,
    private readonly audit: AuditService,
    private readonly locate: LocateService
  ) {}

  // No @RequirePermission on purpose (allowlisted in require-permission-coverage.spec.ts): the
  // cashier and kitchen screens that show the migration banner do not hold settings.manage.
  // The answer is one LAN address of the caller's own tenant, no secret.
  @Get('gateway-address')
  @ApiOperation({ summary: 'Adresa gateway-a lokala, za poruku o selidbi starih ekrana' })
  gatewayAddress(@Req() request: any) {
    return this.locate.gatewayAddress(request.tenantId, request.employeeId);
  }

  @Get('progress')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Napredak prvog pokretanja' })
  getProgress(@Req() request: any) {
    return this.onboarding.getProgress(request.tenantId);
  }

  @Get('prefill')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Podaci pravnog lica za popunjavanje koraka Lokal' })
  prefill(@Req() request: any) {
    return this.steps.prefill(request.tenantId);
  }

  @Post('steps/location')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Korak Lokal: napravi lokal ili preuzmi postojeći' })
  createLocation(@Body() body: CreateLocationDto, @Req() request: any) {
    return this.steps.createLocation(request.tenantId, body as any);
  }

  @Post('steps/stations')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Korak Stanice: napravi podrazumevane stanice' })
  createStations(@Body() body: CreateStationsDto, @Req() request: any) {
    return this.steps.createStations(request.tenantId, body as any);
  }

  @Post('steps/tables')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Korak Stolovi: napravi salu i stolove 1..N' })
  createTables(@Body() body: CreateTablesDto, @Req() request: any) {
    return this.steps.createTables(request.tenantId, body.count);
  }

  @Post('steps/menu')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Korak Meni: prazan meni ili primer menija' })
  loadMenu(@Body() body: LoadMenuDto, @Req() request: any) {
    return this.steps.loadMenu(request.tenantId, body.mode);
  }

  @RejectApiKey()
  @Post('steps/owner_pin')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  // Same limit as PUT /employees/:id/pin: "taken" / "set" is an answer to which PINs the staff use,
  // so this route is the same oracle and must not let a session try PINs one after another.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Korak Vaš PIN za kasu: postavi PIN prijavljenog korisnika' })
  async setOwnerPin(@Body() body: SetOwnerPinDto, @Req() request: any) {
    // The employee is the authenticated caller (request.employeeId from JwtAuthGuard), never a
    // value from the body; the DTO whitelist refuses a body that names one.
    await this.steps.setOwnerPin(request.tenantId, request.employeeId, body.pin);
    // Same row as the manager route, for the same reason: the global audit interceptor reads the
    // actor from fields this guard never sets. Neither the PIN nor its hash is recorded.
    await this.audit.log({
      tenantId: request.tenantId,
      actorType: 'employee',
      actorId: request.employeeId,
      action: 'employee.pin.set',
      resourceType: 'employee',
      resourceId: request.employeeId,
      requestId: request.requestId,
      correlationId: request.correlationId,
      ipAddress: request.ip,
      userAgent: request.headers?.['user-agent'],
    });
    return { updated: true };
  }

  @Post('steps/:key/skip')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preskoči korak prvog pokretanja (osim lokala)' })
  skip(@Param('key') key: string, @Req() request: any) {
    return this.onboarding.skip(request.tenantId, key);
  }
}
