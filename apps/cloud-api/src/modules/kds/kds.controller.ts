import { Body, Controller, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { KdsService } from './kds.service';
import {
  BoardQueryDto,
  BumpItemDto,
  CreateKitchenStationDto,
  ExpoQueryDto,
  ListItemsDto,
  ListStationsQueryDto,
  RecallItemDto,
  UpdateKitchenStationDto,
} from './kds.dto';

@ApiTags('kds')
@Controller('kds')
@RequireModule('production')
export class KdsController {
  constructor(private readonly kdsService: KdsService) {}

  /** Tenantski kontekst dolazi iz zaglavlja `x-tenant-id` (tenant middleware). */
  private tenantIdOf(@Headers('x-tenant-id') tenantId?: string): string | undefined {
    return tenantId;
  }

  // ---------------------------------------------------------------------------
  // Stanice
  // ---------------------------------------------------------------------------

  @Get('stations')
  @ApiOperation({ summary: 'Lista kuhinjskih stanica za lokaciju' })
  @ApiResponse({ status: 200, description: 'Lista stanica' })
  listStations(@Query() query: ListStationsQueryDto, @Headers('x-tenant-id') tenantId?: string) {
    return this.kdsService.listStations(
      query.locationId,
      this.tenantIdOf(tenantId),
      query.includeInactive
    );
  }

  @Post('stations')
  @RequirePermission('kds.manage_station')
  @ApiOperation({ summary: 'Kreiraj kuhinjsku stanicu' })
  @ApiResponse({ status: 201, description: 'Stanica je kreirana' })
  createStation(@Body() body: CreateKitchenStationDto, @Headers('x-tenant-id') tenantId: string) {
    return this.kdsService.createStation({ ...body, tenantId });
  }

  @Patch('stations/:id')
  @RequirePermission('kds.manage_station')
  @ApiOperation({ summary: 'Ažuriraj kuhinjsku stanicu' })
  @ApiResponse({ status: 200, description: 'Stanica je ažurirana' })
  updateStation(
    @Param('id') id: string,
    @Body() body: UpdateKitchenStationDto,
    @Headers('x-tenant-id') tenantId?: string
  ) {
    return this.kdsService.updateStation(id, body, this.tenantIdOf(tenantId));
  }

  // ---------------------------------------------------------------------------
  // Board & stavke
  // ---------------------------------------------------------------------------

  @Get('board')
  @ApiOperation({ summary: 'KDS board za stanicu' })
  @ApiResponse({ status: 200, description: 'Board sa aktivnim narudžbama' })
  getBoard(@Query() query: BoardQueryDto, @Headers('x-tenant-id') tenantId?: string) {
    return this.kdsService.getBoard({
      locationId: query.locationId,
      stationId: query.stationId,
      businessDate: query.businessDate,
      tenantId: this.tenantIdOf(tenantId),
    });
  }

  @Get('expo')
  @ApiOperation({ summary: 'Expo — agregirano stanje svih stanica po narudžbini (FAZA 3 §52-56)' })
  @ApiResponse({
    status: 200,
    description: 'Lista narudžbi sa per-station statusom i overall allReady',
  })
  getExpo(@Query() query: ExpoQueryDto, @Headers('x-tenant-id') tenantId?: string) {
    return this.kdsService.getExpo({
      locationId: query.locationId,
      businessDate: query.businessDate,
      orderId: query.orderId,
      tenantId: this.tenantIdOf(tenantId),
    });
  }

  @Get('items')
  @ApiOperation({ summary: 'Lista stavki na stanici' })
  @ApiResponse({ status: 200, description: 'Lista stavki' })
  listItems(@Query() query: ListItemsDto, @Headers('x-tenant-id') tenantId?: string) {
    return this.kdsService.listItems({ ...query, tenantId: this.tenantIdOf(tenantId) });
  }

  @Patch('items/:itemId/bump')
  @RequirePermission('kds.bump_ticket')
  @ApiOperation({ summary: 'Bump stavke (sent → preparing → ready)' })
  @ApiResponse({ status: 200, description: 'Stavka je bump-ovana' })
  bumpItem(
    @Param('itemId') itemId: string,
    @Body() body: BumpItemDto,
    @Headers('x-tenant-id') tenantId?: string
  ) {
    return this.kdsService.bumpItem(itemId, body, this.tenantIdOf(tenantId));
  }

  @Patch('items/:itemId/recall')
  @RequirePermission('kds.recall_ticket')
  @ApiOperation({
    summary: 'Recall stavke (ready → preparing) — poništi pogrešan bump (FAZA 3 §27)',
  })
  @ApiResponse({ status: 200, description: 'Stavka je recall-ovana' })
  recallItem(
    @Param('itemId') itemId: string,
    @Body() body: RecallItemDto,
    @Headers('x-tenant-id') tenantId?: string
  ) {
    return this.kdsService.recallItem(itemId, body, this.tenantIdOf(tenantId));
  }
}
