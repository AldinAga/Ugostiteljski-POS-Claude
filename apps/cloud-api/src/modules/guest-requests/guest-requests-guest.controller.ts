import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn } from 'class-validator';
import type { Response } from 'express';
import { AuthenticatedRequest, requireGuestTable } from './guest-principal';
import { GuestRequestsService } from './guest-requests.service';
import { GUEST_REQUEST_TYPES, GuestRequestType } from './guest-requests.types';

class CreateGuestRequestDto {
  @IsIn(GUEST_REQUEST_TYPES as unknown as string[])
  type!: GuestRequestType;
}

/**
 * Guest side. Runs the normal JwtAuthGuard -> TenancyGuard chain with the guest
 * session token. The table is the token's `guestTableId` claim, so the body
 * carries only the request type. The DTO has no table/tenant field at all.
 */
@ApiTags('guest')
@Controller('guest/requests')
export class GuestRequestsGuestController {
  constructor(private readonly service: GuestRequestsService) {}

  @Post()
  // A person tapping a button, not a script: 5/min is plenty, and the idempotent
  // create already makes the extra taps free.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Guest calls the waiter or asks for the bill' })
  @ApiResponse({ status: 201, description: 'New open request' })
  @ApiResponse({ status: 200, description: 'An open request of this type already existed' })
  async create(
    @Body() body: CreateGuestRequestDto,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response
  ) {
    const { tenantId, tableId } = requireGuestTable(request);
    const result = await this.service.createForTable({ tenantId, tableId, type: body.type });
    res.status(result.created ? 201 : 200);
    return result.request;
  }

  @Get()
  @ApiOperation({ summary: "This table's requests from the last 2 hours" })
  async list(@Req() request: AuthenticatedRequest) {
    const { tenantId, tableId } = requireGuestTable(request);
    return this.service.listForTable(tenantId, tableId);
  }
}
