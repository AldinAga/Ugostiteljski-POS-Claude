import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { Idempotent } from '../../common/idempotency/idempotency.decorator';
import { OrderService } from './order.service';
import { RbacService } from '../auth/rbac.service';
import {
  AddOrderItemDto,
  CancelOrderDto,
  ChangeOrderStatusDto,
  CloseOrderDto,
  CreateOrderDto,
  ListOrdersDto,
  SendToKitchenDto,
  SetTipDto,
  UpdateItemQuantityDto,
  VoidOrderItemDto,
} from './order.dto';

@ApiTags('narudžbe')
@Controller('orders')
@RequireModule('orders')
export class OrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly rbacService: RbacService
  ) {}

  @Post()
  @RequirePermission('orders.create')
  @Idempotent('order.create')
  @ApiOperation({ summary: 'Kreiraj novu narudžbu' })
  @ApiResponse({ status: 201, description: 'Narudžba je uspešno kreirana' })
  async create(@Body() data: CreateOrderDto, @Req() request: any) {
    // CRITICAL: Override body tenantId with authenticated tenantId from TenancyGuard
    // This prevents cross-tenant order creation where an attacker in Tenant A
    // could pass tenantId: "tenant-b-id" in the body to create orders for Tenant B.
    // The TenancyGuard validates request.tenantId matches the JWT's tenant claim.
    return this.orderService.create({ ...data, tenantId: request.tenantId });
  }

  @Get()
  @RequirePermission('orders.read')
  @ApiOperation({ summary: 'Listaj narudžbe za lokaciju' })
  @ApiResponse({ status: 200, description: 'Lista narudžbi' })
  async list(@Query() query: ListOrdersDto, @Req() request: any) {
    return this.orderService.list({ ...query, tenantId: request.tenantId });
  }

  // Deliberately NOT @RequirePermission('orders.read') here: a QR-guest session
  // (orders.create/add_item/send only, see seed.ts's 'qr_guest' role) must still
  // be able to fetch the ONE order it just created to render its own confirmation
  // screen. list() above stays gated -- that's the endpoint that would otherwise
  // let a guest enumerate every order at the location, not this single-id fetch.
  // findById() already scopes to request.tenantId, so a guest still cannot reach
  // another tenant's order; reaching another table's order at the SAME tenant by
  // guessing its UUID is the accepted residual risk noted in guest.service.ts.
  @Get(':id')
  @ApiOperation({ summary: 'Detalj narudžbe sa stavkama' })
  @ApiResponse({ status: 200, description: 'Detalj narudžbe' })
  @ApiResponse({
    status: 404,
    description: 'Narudžba nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async findById(@Param('id') id: string, @Req() request: any) {
    return this.orderService.findById(id, request.tenantId);
  }

  @Post(':id/items')
  @RequirePermission('orders.add_item')
  @ApiOperation({ summary: 'Dodaj stavku u narudžbu' })
  @ApiResponse({ status: 201, description: 'Stavka je dodata' })
  async addItem(@Param('id') id: string, @Body() body: AddOrderItemDto, @Req() request: any) {
    const { employeeId, expectedRevision, ...item } = body;
    // A discount needs orders.discount, checked for the AUTHENTICATED employee (set by the auth
    // guard chain) — never body.employeeId, which the caller writes. @RequirePermission cannot
    // express "only when the body carries a discount", so the check lives here, the same way
    // ShiftRosterController resolves its conditional permission. Skipped when there is no
    // discount, so the common add-item costs no extra query.
    // Same resolution PermissionGuard uses for the principal.
    const principalId: string | undefined = request.employeeId ?? request.employee?.id;
    const discountAllowed =
      !!item.discountMinor && !!principalId
        ? await this.rbacService.canAccess(request.tenantId, principalId, 'orders.discount')
        : false;
    return this.orderService.addItem(id, item, {
      tenantId: request.tenantId,
      employeeId,
      expectedRevision,
      // pos-web AND the public QR guest session both land here; neither may set its own price.
      priceSource: 'catalog',
      discountAllowed,
    });
  }

  @Post(':id/send-to-kitchen')
  @RequirePermission('orders.send')
  @Idempotent('order.send')
  @ApiOperation({ summary: 'Pošalji stavke u kuhinju' })
  @ApiResponse({ status: 200, description: 'Stavke su poslate u kuhinju' })
  async sendToKitchen(
    @Param('id') id: string,
    @Body() body: SendToKitchenDto,
    @Req() request: any
  ) {
    return this.orderService.sendItemsToKitchen(id, body.itemIds, {
      tenantId: request.tenantId,
      employeeId: body.employeeId,
      expectedRevision: body.expectedRevision,
    });
  }

  @Patch(':id/status')
  @RequirePermission('orders.send')
  @ApiOperation({ summary: 'Promeni status narudžbe' })
  @ApiResponse({ status: 200, description: 'Status narudžbe je promenjen' })
  async changeStatus(
    @Param('id') id: string,
    @Body() body: ChangeOrderStatusDto,
    @Req() request: any
  ) {
    return this.orderService.changeStatus(id, body.status, {
      tenantId: request.tenantId,
      employeeId: body.employeeId,
      note: body.note,
      expectedRevision: body.expectedRevision,
    });
  }

  @Patch(':id/items/:itemId/void')
  @RequirePermission('orders.cancel_sent_item')
  @ApiOperation({ summary: 'Poništi stavku narudžbe' })
  @ApiResponse({ status: 200, description: 'Stavka je poništena' })
  async voidItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: VoidOrderItemDto,
    @Req() request: any
  ) {
    return this.orderService.voidItem(id, itemId, {
      tenantId: request.tenantId,
      reason: body.reason,
      employeeId: body.employeeId,
      expectedRevision: body.expectedRevision,
    });
  }

  @Patch(':id/items/:itemId/quantity')
  @RequirePermission('orders.add_item')
  @ApiOperation({
    summary: 'Izmeni količinu stavke (i pošalji KDS delta event ako je već poslata)',
  })
  @ApiResponse({ status: 200, description: 'Količina stavke je izmenjena' })
  async updateItemQuantity(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: UpdateItemQuantityDto,
    @Req() request: any
  ) {
    return this.orderService.updateItemQuantity(id, itemId, body.quantity, {
      tenantId: request.tenantId,
      employeeId: body.employeeId,
      expectedRevision: body.expectedRevision,
    });
  }

  @Post(':id/cancel')
  @RequirePermission('orders.cancel_order')
  @ApiOperation({ summary: 'Otkaži narudžbu' })
  @ApiResponse({ status: 200, description: 'Narudžba je otkazana' })
  async cancel(@Param('id') id: string, @Body() body: CancelOrderDto, @Req() request: any) {
    return this.orderService.cancelOrder(id, {
      tenantId: request.tenantId,
      employeeId: body.employeeId,
      reason: body.reason,
      expectedRevision: body.expectedRevision,
    });
  }

  @Post(':id/close')
  @RequirePermission('orders.send')
  @ApiOperation({ summary: 'Zatvori narudžbu' })
  @ApiResponse({ status: 200, description: 'Narudžba je zatvorena' })
  async close(@Param('id') id: string, @Body() body: CloseOrderDto, @Req() request: any) {
    return this.orderService.closeOrder(id, {
      tenantId: request.tenantId,
      employeeId: body.employeeId,
      expectedRevision: body.expectedRevision,
    });
  }

  @Patch(':id/tip')
  @RequirePermission('orders.add_item')
  @ApiOperation({ summary: 'Ažuriraj napojnicu' })
  @ApiResponse({ status: 200, description: 'Napojnica je ažurirana' })
  async setTip(@Param('id') id: string, @Body() body: SetTipDto, @Req() request: any) {
    return this.orderService.setTip(id, body.tipMinor, {
      tenantId: request.tenantId,
      expectedRevision: body.expectedRevision,
    });
  }
}
