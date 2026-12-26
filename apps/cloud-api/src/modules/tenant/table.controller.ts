import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { TableService } from './table.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateTableDto, UpdateTableDto, UpdateTableStatusDto } from './tenant.dto';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { AllowBlockedLicence } from '../../common/guards/blocked-licence.decorator';
import { AllowApiKey, RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { GuestQrTokenService } from '../../common/guest-qr-token.service';

@ApiTags('tables')
@Controller('tables')
@RequireModule('tenancy')
@AllowApiKey()
export class TableController {
  constructor(
    private readonly tableService: TableService,
    private readonly guestQrToken: GuestQrTokenService
  ) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new table in an area' })
  @ApiResponse({ status: 201, description: 'Table created successfully' })
  async create(@Body() data: CreateTableDto, @Req() request: any) {
    // TenancyGuard establishes request.tenantId and throws when it is missing,
    // so this is the authenticated tenant, never a client-supplied one.
    return this.tableService.create(data, request.tenantId);
  }

  @Get()
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('venue.view')
  @ApiOperation({ summary: 'List tables, optionally filtered by areaId and activeOnly' })
  @ApiResponse({ status: 200, description: 'List of tables' })
  async findAll(
    @Req() request: any,
    @Query('areaId') areaId?: string,
    @Query('activeOnly') activeOnly?: string
  ) {
    if (!areaId) throw new BadRequestException('areaId query parameter je obavezan.');
    const onlyActive = activeOnly === 'true';
    return this.tableService.findByArea(areaId, request.tenantId, onlyActive);
  }

  @Get(':id')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('venue.view')
  @ApiOperation({ summary: 'Get table by ID' })
  @ApiResponse({ status: 200, description: 'Table found' })
  @ApiResponse({ status: 404, description: 'Table not found' })
  async findById(@Param('id') id: string, @Req() request: any) {
    return this.tableService.findById(id, request.tenantId);
  }

  // Confirms the table belongs to the caller's own tenant before signing anything for it --
  // the token itself only ever encodes the id (see GuestQrTokenService), but a staff member
  // must not be able to print a working QR code for a table that isn't theirs.
  @RejectApiKey() // the token never expires, so a key must not be able to mint one
  @Get(':id/qr-token')
  @RequirePermission('pos.tables.manage')
  @ApiOperation({ summary: "Get the signed QR token for printing this table's guest-order code" })
  @ApiResponse({ status: 200, description: 'Signed token for POST /guest/session' })
  @ApiResponse({ status: 404, description: 'Table not found' })
  async getQrToken(@Param('id') id: string, @Req() request: any) {
    // findById throws NotFoundException for a foreign id, so signing is unreachable then.
    const table = await this.tableService.findById(id, request.tenantId);
    return { token: this.guestQrToken.signTableToken(table.id) };
  }

  @Put(':id/status')
  @RequirePermission('pos.tables.manage')
  @ApiOperation({ summary: 'Update table status' })
  @ApiResponse({ status: 200, description: 'Table status updated' })
  async updateStatus(
    @Param('id') id: string,
    @Body() body: UpdateTableStatusDto,
    @Req() request: any
  ) {
    return this.tableService.updateStatus(id, body.status, request.tenantId);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update table' })
  @ApiResponse({ status: 200, description: 'Table updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateTableDto, @Req() request: any) {
    return this.tableService.update(id, data, request.tenantId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (deactivate) table' })
  @ApiResponse({ status: 204, description: 'Table deactivated' })
  async delete(@Param('id') id: string, @Req() request: any) {
    await this.tableService.delete(id, request.tenantId);
  }
}
