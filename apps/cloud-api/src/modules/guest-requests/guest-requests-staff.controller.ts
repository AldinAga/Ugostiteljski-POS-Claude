import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { AuthenticatedRequest, requireStaffPrincipal } from './guest-principal';
import { GuestRequestsService } from './guest-requests.service';
import { AllowApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';

class ListGuestRequestsQueryDto {
  @IsUUID()
  locationId!: string;

  // Only open requests are listed; the param is accepted so the documented
  // `?status=open` URL validates.
  @IsOptional()
  @IsIn(['open'])
  status?: 'open';
}

/** Staff side. Every handler goes through requireStaffPrincipal, which refuses the QR-guest token. */
@ApiTags('guest-requests')
// A waiter call or bill request is part of the QR ordering flow, so it follows 'orders'.
@RequireModule('orders')
@Controller('guest-requests')
@AllowApiKey() // acknowledge and close guest requests for MCP
export class GuestRequestsStaffController {
  constructor(private readonly service: GuestRequestsService) {}

  @Get()
  @RequirePermission('orders.read')
  @ApiOperation({ summary: 'Open guest requests at a location, oldest first' })
  async list(@Query() query: ListGuestRequestsQueryDto, @Req() request: AuthenticatedRequest) {
    const { tenantId } = requireStaffPrincipal(request);
    return this.service.listOpenForLocation(tenantId, query.locationId);
  }

  @Post(':id/acknowledge')
  @RequirePermission('orders.read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Take a guest request (single winner)' })
  @ApiResponse({ status: 409, description: 'Zahtev je već preuzet' })
  async acknowledge(@Param('id', ParseUUIDPipe) id: string, @Req() request: AuthenticatedRequest) {
    const { tenantId, employeeId } = requireStaffPrincipal(request);
    return this.service.acknowledge(tenantId, id, employeeId);
  }

  @Post(':id/close')
  @RequirePermission('orders.read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Close an acknowledged guest request (call-waiter v2, flag off by default)',
  })
  @ApiResponse({ status: 409, description: 'Zahtev nije u stanju za zatvaranje' })
  async close(@Param('id', ParseUUIDPipe) id: string, @Req() request: AuthenticatedRequest) {
    const { tenantId } = requireStaffPrincipal(request);
    return this.service.close(tenantId, id);
  }
}
