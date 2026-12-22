import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Optional,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { tokensMatch } from '../owner/daily-summary';
import { ParentRequestError, ParentUnavailableError } from './parent-link.errors';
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
  private readonly logger = new Logger(ParentLinkJobsController.name);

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
        this.logger.error(`Sinhronizacija sa Centralnim adminom nije uspela: ${e.message}`);
        throw new ServiceUnavailableException(e.message);
      }
      if (e instanceof ParentRequestError) {
        // feed polling hits the parent outside the per-row handler (e.g. 401 after rotation)
        const msg = `Centralni admin je odbio zahtev (HTTP ${e.status}, ${e.code})`;
        this.logger.error(msg);
        throw new ServiceUnavailableException(msg);
      }
      throw e;
    }
  }
}
