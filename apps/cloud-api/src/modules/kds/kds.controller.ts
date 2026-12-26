import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AllowApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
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
@AllowApiKey() // stations, bump and recall for MCP
@RequireModule('production')
export class KdsController {
  constructor(private readonly kdsService: KdsService) {}

  /**
   * The authenticated tenant, from the request — NOT from a client header.
   *
   * WHAT THIS REPLACED, AND WHY IT MATTERED:
   *
   * Every handler here used to take `@Headers('x-tenant-id')` and pass it on.
   * `TenancyGuard` compares that header against the authenticated tenant only
   * WHEN IT IS PRESENT — its loop skips `undefined` selectors and returns true.
   * So omitting the header passed the guard and handed `undefined` to
   * `KdsService`, where every tenant predicate is conditional (`if (tenantId)`).
   * The whole module became unscoped: `GET /kds/board` and `GET /kds/expo`
   * returned another tenant's kitchen given one of their location ids, and
   * `PATCH /kds/items/:id/bump` wrote to it.
   *
   * Three things had to be true at once, and all three were:
   *   - `TenantMiddleware` does not populate the header. It READS it into
   *     AsyncLocalStorage and calls itself a skeleton whose resolution comes
   *     "in a later phase".
   *   - `TenancyGuard` validates selectors; it never establishes identity. Its
   *     own doc comment says so.
   *   - `apps/kds-web` never sends the header — its axios client sets only
   *     `X-Client-Cookie-Capable` and `X-CSRF-Token`.
   *
   * So the unscoped path was the shipped one, and it looked correct in normal
   * use because a legitimate caller's own `locationId` returns their own rows.
   *
   * `request.tenantId` is set by `JwtAuthGuard` from the verified session and
   * `TenancyGuard` throws when it is absent, so this cannot be undefined on any
   * route in this controller.
   */
  private tenantOf(request: { tenantId?: string }): string {
    const tenantId = request?.tenantId;
    if (!tenantId) throw new BadRequestException('Nedostaje tenant u zahtevu.');
    return tenantId;
  }

  /**
   * The location a request may read or act on. A till or kitchen screen that came through its
   * gateway (GatewayTerminalGuard) is bound to its own location, so the principal's location
   * REPLACES whatever the client put in the query: a client-supplied location id is a selector,
   * not authorization. Employee sessions without a terminal keep the id they sent (their reach is
   * the tenant, as before).
   */
  private locationOf(request: any, requested: string): string {
    return request?.gatewayTerminal?.locationId ?? requested;
  }

  /** Item actions are narrowed to the terminal's location; empty for a plain employee session. */
  private scopeOf(request: any): { locationId: string } | undefined {
    const locationId = request?.gatewayTerminal?.locationId;
    return locationId ? { locationId } : undefined;
  }

  // ---------------------------------------------------------------------------
  // Stanice
  // ---------------------------------------------------------------------------

  @Get('stations')
  @AllowLapsedLicence()
  @RequirePermission('kds.orders.view')
  @ApiOperation({ summary: 'Lista kuhinjskih stanica za lokaciju' })
  @ApiResponse({ status: 200, description: 'Lista stanica' })
  listStations(@Query() query: ListStationsQueryDto, @Req() request: any) {
    return this.kdsService.listStations(
      this.locationOf(request, query.locationId),
      this.tenantOf(request),
      query.includeInactive
    );
  }

  @Post('stations')
  @RequirePermission('kds.manage_station')
  @ApiOperation({ summary: 'Kreiraj kuhinjsku stanicu' })
  @ApiResponse({ status: 201, description: 'Stanica je kreirana' })
  createStation(@Body() body: CreateKitchenStationDto, @Req() request: any) {
    return this.kdsService.createStation({ ...body, tenantId: this.tenantOf(request) });
  }

  @Patch('stations/:id')
  @RequirePermission('kds.manage_station')
  @ApiOperation({ summary: 'Ažuriraj kuhinjsku stanicu' })
  @ApiResponse({ status: 200, description: 'Stanica je ažurirana' })
  updateStation(
    @Param('id') id: string,
    @Body() body: UpdateKitchenStationDto,
    @Req() request: any
  ) {
    return this.kdsService.updateStation(id, body, this.tenantOf(request));
  }

  // ---------------------------------------------------------------------------
  // Board & stavke
  // ---------------------------------------------------------------------------

  @Get('board')
  @AllowLapsedLicence()
  @RequirePermission('kds.orders.view')
  @ApiOperation({ summary: 'KDS board za stanicu' })
  @ApiResponse({ status: 200, description: 'Board sa aktivnim narudžbama' })
  getBoard(@Query() query: BoardQueryDto, @Req() request: any) {
    return this.kdsService.getBoard({
      locationId: this.locationOf(request, query.locationId),
      stationId: query.stationId,
      businessDate: query.businessDate,
      tenantId: this.tenantOf(request),
      // An automation key only looks: a board read must not claim SLA alerts or raise notifications.
      readOnly: request.licence?.state === 'EXPIRED' || request.authMethod === 'mcp',
    });
  }

  @Get('expo')
  @AllowLapsedLicence()
  @RequirePermission('kds.orders.view')
  @ApiOperation({ summary: 'Expo — agregirano stanje svih stanica po narudžbini (FAZA 3 §52-56)' })
  @ApiResponse({
    status: 200,
    description: 'Lista narudžbi sa per-station statusom i overall allReady',
  })
  getExpo(@Query() query: ExpoQueryDto, @Req() request: any) {
    return this.kdsService.getExpo({
      locationId: this.locationOf(request, query.locationId),
      businessDate: query.businessDate,
      orderId: query.orderId,
      tenantId: this.tenantOf(request),
    });
  }

  @Get('items')
  @AllowLapsedLicence()
  @RequirePermission('kds.orders.view')
  @ApiOperation({ summary: 'Lista stavki na stanici' })
  @ApiResponse({ status: 200, description: 'Lista stavki' })
  listItems(@Query() query: ListItemsDto, @Req() request: any) {
    return this.kdsService.listItems({
      ...query,
      locationId: this.locationOf(request, query.locationId),
      tenantId: this.tenantOf(request),
    });
  }

  // Allowed after a genuine licence expiry: it only moves a ticket item that is already in the
  // kitchen forward (queued -> preparing -> ready, never on a closed order), adds no content.
  // recall (undoing a finish) stays locked.
  @Patch('items/:itemId/bump')
  @AllowLapsedLicence()
  @RequirePermission('kds.bump_ticket')
  @ApiOperation({ summary: 'Bump stavke (sent → preparing → ready)' })
  @ApiResponse({ status: 200, description: 'Stavka je bump-ovana' })
  bumpItem(@Param('itemId') itemId: string, @Body() body: BumpItemDto, @Req() request: any) {
    const scope = this.scopeOf(request);
    if (request.licence?.state === 'EXPIRED') {
      // Finishing work after an expiry notifies nobody (no push/email from a lapsed restaurant).
      return this.kdsService.bumpItem(itemId, body, this.tenantOf(request), scope ?? {}, {
        quiet: true,
      });
    }
    return scope
      ? this.kdsService.bumpItem(itemId, body, this.tenantOf(request), scope)
      : this.kdsService.bumpItem(itemId, body, this.tenantOf(request));
  }

  @Patch('items/:itemId/recall')
  @RequirePermission('kds.recall_ticket')
  @ApiOperation({
    summary: 'Recall stavke (ready → preparing) — poništi pogrešan bump (FAZA 3 §27)',
  })
  @ApiResponse({ status: 200, description: 'Stavka je recall-ovana' })
  recallItem(@Param('itemId') itemId: string, @Body() body: RecallItemDto, @Req() request: any) {
    const scope = this.scopeOf(request);
    return scope
      ? this.kdsService.recallItem(itemId, body, this.tenantOf(request), scope)
      : this.kdsService.recallItem(itemId, body, this.tenantOf(request));
  }
}
