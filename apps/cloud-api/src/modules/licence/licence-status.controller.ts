import { Controller, Get, Req } from '@nestjs/common';
import { AllowKdsTerminal } from '../../common/guards/permissions.decorator';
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
  // A kitchen screen signs in with gateway credentials, not an employee permission; with no
  // @RequirePermission only @AllowKdsTerminal lets it past PermissionGuard (as GET /tenants/me/branding).
  @Get('status')
  @SkipLicence()
  @AllowKdsTerminal()
  getStatus(@Req() request: { tenantId: string }) {
    return this.status.getStatus(request.tenantId);
  }
}
