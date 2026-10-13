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
import { tokensMatch } from '../owner/daily-summary';
import { ParentUnavailableError } from './parent-link.errors';
import { ParentSyncService } from './parent-sync.service';

export const PARENT_LINK_JOB_TOKEN = 'PARENT_LINK_JOB_TOKEN';

/**
 * Server-to-server triggers for the parent link, same pattern as InternalJobsController
 * (cloud-api has no scheduler; cloud-worker's repeatable BullMQ jobs call these over the
 * compose network, authenticated by INTERNAL_JOB_TOKEN). A parent outage answers 503 so the
 * worker job fails visibly and is retried -- it is never reported as a completed sync.
 */
@ApiExcludeController()
@Controller('internal/jobs')
export class ParentLinkJobsController {
  constructor(
    private readonly sync: ParentSyncService,
    @Optional() @Inject(PARENT_LINK_JOB_TOKEN) private readonly token: string = ''
  ) {}

  @Post('parent-feed')
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  parentFeed(@Headers('x-internal-job-token') given: string | undefined) {
    this.authorise(given);
    return this.guard(() => this.sync.syncFeed());
  }

  @Post('parent-licence-sweep')
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  parentLicenceSweep(@Headers('x-internal-job-token') given: string | undefined) {
    this.authorise(given);
    return this.guard(() => this.sync.refreshAllLicences());
  }

  private authorise(given: string | undefined) {
    if (!this.token) throw new ServiceUnavailableException('Interni poslovi nisu podešeni');
    if (!given || !tokensMatch(given, this.token)) throw new UnauthorizedException();
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      if (e instanceof ParentUnavailableError) {
        throw new ServiceUnavailableException(e.message);
      }
      throw e;
    }
  }
}
