import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { OwnerDigestService } from './owner-digest.service';
import { tokensMatch } from './daily-summary';

export const INTERNAL_JOB_TOKEN = 'INTERNAL_JOB_TOKEN';

/**
 * Server-to-server trigger for scheduled work. cloud-api has no scheduler, so
 * cloud-worker's repeatable BullMQ job calls this over the compose network.
 * Authenticated by a shared secret, not a tenant principal (hence SkipAuth /
 * SkipTenancy). Unconfigured = 503, so a missing secret is visible as a failed
 * job in the worker, never as a quiet success.
 */
@ApiExcludeController()
@Controller('internal/jobs')
export class InternalJobsController {
  constructor(
    private readonly digest: OwnerDigestService,
    @Optional() @Inject(INTERNAL_JOB_TOKEN) private readonly token: string = ''
  ) {}

  @Post('daily-summary')
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  async dailySummary(@Headers('x-internal-job-token') given: string | undefined) {
    if (!this.token) throw new ServiceUnavailableException('Interni poslovi nisu podešeni');
    if (!given || !tokensMatch(given, this.token)) throw new UnauthorizedException();
    return this.digest.raiseDue(new Date());
  }
}
