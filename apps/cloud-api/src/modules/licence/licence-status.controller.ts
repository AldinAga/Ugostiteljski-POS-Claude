import { Controller, Get, Req } from '@nestjs/common';
import { LicenceStatusService } from './licence-status.service';
import { SkipLicence } from './skip-licence.decorator';

@Controller('licence')
export class LicenceStatusController {
  constructor(private readonly status: LicenceStatusService) {}

  /**
   * Must answer for an expired or hard-locked restaurant too: that is when the owner needs it.
   * Still behind JwtAuthGuard and TenancyGuard; the tenant comes only from the verified token.
   * No @RequirePermission: any signed-in employee of the tenant may read it.
   */
  @Get('status')
  @SkipLicence()
  getStatus(@Req() request: { tenantId: string }) {
    return this.status.getStatus(request.tenantId);
  }
}
