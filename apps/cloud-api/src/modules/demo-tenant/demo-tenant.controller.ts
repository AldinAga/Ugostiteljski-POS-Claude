import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { assertDemoSeedAllowed } from '../../database/seed-guard';
import { tokensMatch } from '../owner/daily-summary';
import { demoConfigStatus, demoTenantLimit, usableDemoAdminToken } from './demo-config';
import { DemoTenantService, type DemoAudit } from './demo-tenant.service';

export const DEMO_ADMIN_TOKEN = 'DEMO_ADMIN_TOKEN';
/** The identity audit rows carry: the token is shared, so this names the channel, not a person. */
export const DEMO_ADMIN_ACTOR = 'internal:demo-admin';

export class CreateDemoTenantDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;
}

/**
 * Demo restorani za Centralni admin (server-to-server, nikad tenant token). Isti obrazac kao
 * ParentLinkJobsController, but with its OWN secret: x-internal-job-token must equal
 * DEMO_ADMIN_TOKEN (>= 32 characters), not the shared INTERNAL_JOB_TOKEN that the worker holds.
 * Called ONLY server-to-server (the Centralni admin BFF); the token never goes to a browser, and
 * the public edge (Caddy, nginx) answers 404 for /api/v1/internal/*. SkipAuth + SkipTenancy.
 * Nepodešen token je 503, pogrešan ili odsutan 401, a tenant JWT bez internog tokena 403:
 * demo restorane ne pravi, resetuje ni briše nijedan tenant korisnik.
 *
 * Reset i brisanje rade samo nad is_demo tenantima; to garantuje servis (purger drži
 * SELECT … FOR UPDATE nad redom), ne ova klasa.
 */
@ApiExcludeController()
@Controller('internal/demo-tenants')
export class DemoTenantController {
  constructor(
    private readonly demos: DemoTenantService,
    @Optional() @Inject(DEMO_ADMIN_TOKEN) private readonly token: string = ''
  ) {}

  @Get('config')
  @SkipAuth()
  @SkipTenancy()
  config(@Headers() headers: Record<string, string | undefined>) {
    this.authorise(headers);
    return demoConfigStatus(process.env);
  }

  @Get()
  @SkipAuth()
  @SkipTenancy()
  list(@Headers() headers: Record<string, string | undefined>) {
    this.authorise(headers);
    return this.demos.list();
  }

  @Post()
  @SkipAuth()
  @SkipTenancy()
  async create(
    @Headers() headers: Record<string, string | undefined>,
    @Body() body: CreateDemoTenantDto,
    @Res({ passthrough: true })
    res: { status(code: number): unknown; setHeader(name: string, value: string): unknown }
  ) {
    this.authorise(headers);
    this.refuseInProduction('demo-api create');
    const key = headers['idempotency-key']?.trim();
    // Without a key a double click would make two demos, so the key is not optional.
    if (!key || key.length > 200) {
      throw new BadRequestException('Zaglavlje Idempotency-Key je obavezno (najviše 200 znakova).');
    }
    const result = await this.demos.createIdempotent(
      { name: body?.name, idempotencyKey: key, maxDemos: this.limit() },
      this.audit(headers)
    );
    if (result.replayed) {
      // Same key, same demo: 200 with its public view. The credentials were shown once.
      res.status(HttpStatus.OK);
      return { replayed: true, tenant: result.tenant };
    }
    res.status(HttpStatus.CREATED);
    // The body carries the one-time owner password and PINs: no proxy or browser may keep it.
    res.setHeader('Cache-Control', 'no-store');
    return { replayed: false, ...result.credentials };
  }

  @Post(':id/reset')
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  async reset(
    @Headers() headers: Record<string, string | undefined>,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): unknown }
  ) {
    this.authorise(headers);
    this.refuseInProduction('demo-api reset');
    const out = await this.demos.reset(id, { audit: this.audit(headers) });
    res.setHeader('Cache-Control', 'no-store');
    return out;
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  async remove(
    @Headers() headers: Record<string, string | undefined>,
    @Param('id', new ParseUUIDPipe()) id: string
  ) {
    this.authorise(headers);
    await this.demos.remove(id, this.audit(headers));
    return { deleted: true };
  }

  private authorise(headers: Record<string, string | undefined>) {
    // A short token counts as not configured: the only barrier on this route is its secrecy.
    if (!usableDemoAdminToken(this.token)) {
      throw new ServiceUnavailableException('Demo administracija nije podešena');
    }
    const given = headers['x-internal-job-token'];
    if (!given) {
      // A tenant user's bearer token is a caller who is known and not allowed; no credentials at
      // all is simply unauthenticated.
      if (headers.authorization) throw new ForbiddenException();
      throw new UnauthorizedException();
    }
    if (!tokensMatch(given, this.token)) throw new UnauthorizedException();
  }

  private audit(headers: Record<string, string | undefined>): DemoAudit {
    // A label for the audit trail, not an identity: anything outside this alphabet becomes '_'.
    const operator = headers['x-operator']
      ?.trim()
      .replace(/[^a-zA-Z0-9._@ -]/g, '_')
      .slice(0, 100);
    return { actorId: DEMO_ADMIN_ACTOR, ...(operator ? { operator } : {}) };
  }

  /** A broken DEMO_TENANT_LIMIT stops the create (503) instead of falling back to a default. */
  private limit(): number {
    try {
      return demoTenantLimit(process.env.DEMO_TENANT_LIMIT);
    } catch (e) {
      throw new ServiceUnavailableException((e as Error).message);
    }
  }

  /** The seed guard of #138: demo credentials are never written when APP_ENV/NODE_ENV is production. */
  private refuseInProduction(script: string) {
    try {
      assertDemoSeedAllowed(script);
    } catch (e) {
      throw new ForbiddenException((e as Error).message);
    }
  }
}
