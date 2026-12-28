import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AllowApiKey, RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { licenceRefusal } from '../licence/licence-refusal';
import type { RequestLicence } from '../licence/licence-state.service';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { AllowBlockedLicence } from '../../common/guards/blocked-licence.decorator';
import { GuestAllowed } from '../../common/guards/guest-allowed.decorator';
import { Idempotent } from '../../common/idempotency/idempotency.decorator';
import { OrderService } from './order.service';
import { RbacService } from '../auth/rbac.service';
import {
  AddOrderItemDto,
  CancelOrderDto,
  ChangeOrderStatusDto,
  CloseOrderDto,
  CreateOrderDto,
  ForceCloseOrderDto,
  ListOrdersDto,
  SendToKitchenDto,
  SetTipDto,
  UpdateItemQuantityDto,
  VoidOrderItemDto,
} from './order.dto';

@ApiTags('narudžbe')
@Controller('orders')
@AllowApiKey() // orders, kitchen and non-money status moves for MCP; anything that raises or lowers a bill or closes it is @RejectApiKey (owner: MCP never touches money)
@RequireModule('orders')
export class OrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly rbacService: RbacService
  ) {}

  @Post()
  @RequirePermission('orders.create')
  // guest-web cart submit (1/3): the QR guest opens its own order.
  @GuestAllowed()
  @Idempotent('order.create')
  @ApiOperation({ summary: 'Kreiraj novu narudžbu' })
  @ApiResponse({ status: 201, description: 'Narudžba je uspešno kreirana' })
  async create(@Body() data: CreateOrderDto, @Req() request: any) {
    // CRITICAL: Override body tenantId with authenticated tenantId from TenancyGuard
    // This prevents cross-tenant order creation where an attacker in Tenant A
    // could pass tenantId: "tenant-b-id" in the body to create orders for Tenant B.
    // The TenancyGuard validates request.tenantId matches the JWT's tenant claim.
    // An automation key takes the venue's currency and business day from the server: letting a
    // caller set them would book an order into another day or currency.
    if (
      request.authMethod === 'mcp' &&
      (data.currency !== undefined || data.businessDate !== undefined)
    ) {
      throw new BadRequestException(
        'currency and businessDate are set by the server for an API key'
      );
    }
    const order = { ...data, tenantId: request.tenantId };
    // From the token claim: a QR guest may not open a new bill at a table whose bill a till has
    // taken over (it would never be charged there). Staff calls are unchanged.
    return request.guestTableId
      ? this.orderService.create(order, { guestTableId: request.guestTableId })
      : this.orderService.create(order);
  }

  @Get()
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('orders.read')
  @ApiOperation({ summary: 'Listaj narudžbe za lokaciju' })
  @ApiResponse({ status: 200, description: 'Lista narudžbi' })
  async list(@Query() query: ListOrdersDto, @Req() request: any) {
    return this.orderService.list({ ...query, tenantId: request.tenantId });
  }

  // Historically left without @RequirePermission so a QR guest could fetch its
  // own order; it now requires orders.read like the list above (the guest role
  // does not hold it). guest-web never calls it, so it is NOT @GuestAllowed():
  // GuestTokenGuard refuses a guest token here, which also closes reading another
  // table's order at the same tenant by guessing its UUID. Staff behaviour is
  // unchanged. Mark it only together with a table-scoped check if guest-web ever
  // needs it (guest-allowed-routes.spec.ts will demand the marker).
  @Get(':id')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('orders.read')
  @ApiOperation({ summary: 'Detalj narudžbe sa stavkama' })
  @ApiResponse({ status: 200, description: 'Detalj narudžbe' })
  @ApiResponse({
    status: 404,
    description: 'Narudžba nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async findById(@Param('id') id: string, @Req() request: any) {
    return this.orderService.findById(id, request.tenantId);
  }

  // Split by items: what each line is worth, what is paid on it and what is left. Same
  // permission as reading the bill itself; staff only (a guest token is refused like :id above).
  @Get(':id/item-balances')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('orders.read')
  @ApiOperation({ summary: 'Stanje plaćanja po stavkama računa (podela po stavkama)' })
  @ApiResponse({
    status: 200,
    description: 'Niz { orderItemId, lineTotalMinor, allocatedMinor, remainingMinor }',
  })
  async itemBalances(@Param('id', ParseUUIDPipe) id: string, @Req() request: any) {
    return this.orderService.getItemBalances(id, request.tenantId);
  }

  @Post(':id/items')
  @RejectApiKey() // raises the amount of an open bill and a key cannot take it back; a person only
  @RequirePermission('orders.add_item')
  // guest-web cart submit (2/3).
  @GuestAllowed()
  @ApiOperation({ summary: 'Dodaj stavku u narudžbu' })
  @ApiResponse({ status: 201, description: 'Stavka je dodata' })
  async addItem(@Param('id') id: string, @Body() body: AddOrderItemDto, @Req() request: any) {
    const { employeeId, expectedRevision, ...item } = body;
    // Owner decision: an automation key never touches money, and a line discount lowers the bill.
    if (request.authMethod === 'mcp' && item.discountMinor) {
      throw new ForbiddenException('An API key cannot set a discount; a person does that');
    }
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
      // From the token claim, never the body: a guest may not add to an order a till adopted.
      guestTableId: request.guestTableId,
    });
  }

  @Post(':id/send-to-kitchen')
  @RequirePermission('orders.send')
  // guest-web cart submit (3/3). The other orders.send routes (status, close...)
  // stay closed to the guest even though its role carries the permission.
  @GuestAllowed()
  @Idempotent('order.send', { replaySafe: true })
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
      guestTableId: request.guestTableId,
    });
  }

  @Patch(':id/status')
  @AllowLapsedLicence()
  @RequirePermission('orders.send')
  @ApiOperation({ summary: 'Promeni status narudžbe' })
  @ApiResponse({ status: 200, description: 'Status narudžbe je promenjen' })
  async changeStatus(
    @Param('id') id: string,
    @Body() body: ChangeOrderStatusDto,
    @Req() request: any
  ) {
    // orders.send (waiter, QR guest role) must not open the protected endings: cancelling needs
    // orders.cancel_order (POST :id/cancel) and a storno has its own flow with a refund. Refused
    // here, not rerouted, so this route cannot be a way around either.
    if (body.status === 'cancelled' || body.status === 'voided') {
      throw new ForbiddenException(
        'Otkazivanje i storno ne idu preko ove rute — koristite POST /orders/:id/cancel odnosno storno tok'
      );
    }
    // Owner decision: closing a bill is money, so a key may move an order along but not close it.
    if (request.authMethod === 'mcp' && body.status === 'closed') {
      throw new ForbiddenException('An API key cannot close a bill; a person does that');
    }
    // After a genuine licence expiry this route (the only status route marked
    // @AllowLapsedLicence) only FINISHES an order that is already in the kitchen: the target must
    // be a finishing status here, and the service checks the order's current status in the same
    // transaction. Sending something new to the kitchen stays locked (402).
    // NONE reaches here only as the parent's cancelled 'none' on the till set: also a lock.
    const lapsed = request.licence?.state === 'EXPIRED' || request.licence?.state === 'NONE';
    if (lapsed && !OrderController.LAPSED_FINISH_TARGETS.has(body.status)) {
      throw OrderController.lapsedRefusal(request.licence);
    }
    return this.orderService.changeStatus(id, body.status, {
      lapsedFinish: lapsed,
      licence: request.licence,
      tenantId: request.tenantId,
      // The authenticated employee, never body.employeeId: that is the caller's claim and an
      // unknown id would fail the history FK as a 500.
      employeeId: OrderController.principal(request),
      note: body.note,
      expectedRevision: body.expectedRevision,
    });
  }

  private static readonly LAPSED_FINISH_TARGETS = new Set([
    'in_progress',
    'ready',
    'served',
    'closed',
  ]);

  /** Same body LicenceGuard answers with for a genuine expiry (one factory: licence-refusal.ts). */
  static lapsedRefusal(licence?: Pick<RequestLicence, 'state' | 'reason'>) {
    return licenceRefusal(licence ?? { state: 'EXPIRED', reason: 'expired' });
  }

  private static principal(request: any): string | undefined {
    // Same resolution PermissionGuard uses for the principal.
    return request.employeeId ?? request.employee?.id;
  }

  // Ruling: taking back a line not yet sent needs only orders.add_item (whoever may add it may
  // remove it); voiding one already sent to the kitchen needs orders.cancel_sent_item. The guard
  // checks the first; the second depends on the item's status, so it is resolved here for the
  // AUTHENTICATED employee and enforced by OrderService.voidItem inside the write. Same rule as
  // the Site Gateway's item-void route and the sync re-check.
  @Patch(':id/items/:itemId/void')
  @RejectApiKey() // voiding a sent line can close the bill without payment; a person only
  @RequirePermission('orders.add_item')
  @ApiOperation({ summary: 'Poništi stavku narudžbe' })
  @ApiResponse({ status: 200, description: 'Stavka je poništena' })
  @ApiResponse({ status: 403, description: 'Stavka je poslata u kuhinju, a nedostaje dozvola' })
  async voidItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: VoidOrderItemDto,
    @Req() request: any
  ) {
    // Same resolution PermissionGuard uses for the principal; never body.employeeId.
    const principalId: string | undefined = request.employeeId ?? request.employee?.id;
    const allowSent = principalId
      ? await this.rbacService.canAccess(request.tenantId, principalId, 'orders.cancel_sent_item')
      : false;
    return this.orderService.voidItem(id, itemId, {
      tenantId: request.tenantId,
      reason: body.reason,
      // The principal only: PermissionGuard guarantees one, and the body is the caller's claim.
      employeeId: principalId,
      expectedRevision: body.expectedRevision,
      allowSent,
    });
  }

  @Patch(':id/items/:itemId/quantity')
  @RejectApiKey() // changing a sent line can close the bill without payment; a person only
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
    // Same ruling as voidItem: raising the quantity or editing a line not yet sent needs only
    // orders.add_item (the guard); LOWERING one already sent is a partial void and needs
    // orders.cancel_sent_item plus a reason. Resolved here for the AUTHENTICATED employee,
    // enforced by OrderService inside the write.
    const principalId = OrderController.principal(request);
    const allowReduceSent = principalId
      ? await this.rbacService.canAccess(request.tenantId, principalId, 'orders.cancel_sent_item')
      : false;
    return this.orderService.updateItemQuantity(id, itemId, body.quantity, {
      tenantId: request.tenantId,
      // The principal, never body.employeeId (the caller's claim; an unknown id fails the FK).
      employeeId: principalId,
      expectedRevision: body.expectedRevision,
      reason: body.reason,
      allowReduceSent,
    });
  }

  @Post(':id/cancel')
  @RejectApiKey() // does not check what was already paid; a person only
  @RequirePermission('orders.cancel_order')
  @ApiOperation({ summary: 'Otkaži narudžbu' })
  @ApiResponse({ status: 200, description: 'Narudžba je otkazana' })
  async cancel(@Param('id') id: string, @Body() body: CancelOrderDto, @Req() request: any) {
    return this.orderService.cancelOrder(id, {
      tenantId: request.tenantId,
      employeeId: OrderController.principal(request),
      reason: body.reason,
      expectedRevision: body.expectedRevision,
    });
  }

  @Post(':id/close')
  @RejectApiKey() // closing a bill is money (owner decision: MCP never touches money)
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('orders.send')
  @ApiOperation({ summary: 'Zatvori narudžbu' })
  @ApiResponse({ status: 200, description: 'Narudžba je zatvorena' })
  async close(@Param('id') id: string, @Body() body: CloseOrderDto, @Req() request: any) {
    // After a genuine expiry an existing bill is still closed (by being paid in full); the service
    // refuses a bill that was never sent, and closing without full payment is never possible there.
    return this.orderService.closeOrder(id, {
      tenantId: request.tenantId,
      employeeId: OrderController.principal(request),
      expectedRevision: body.expectedRevision,
      lapsedFinish: request.licence?.state === 'EXPIRED' || request.licence?.state === 'NONE',
      licence: request.licence,
    });
  }

  // Manager override for a bill nobody paid. Its own route so the guard asks for
  // orders.force_close ALONE: a manager role need not hold orders.send, and a waiter's
  // orders.send opens nothing here. Reason is mandatory; the service records it with the actor.
  @Post(':id/force-close')
  @RejectApiKey() // skips payment checks: money bypass stays with a person until the owner decides
  @HttpCode(200)
  @RequirePermission('orders.force_close')
  @ApiOperation({ summary: 'Prinudno zatvori neplaćenu narudžbu (menadžer, uz razlog)' })
  @ApiResponse({ status: 200, description: 'Narudžba je zatvorena, razlog je upisan' })
  async forceClose(@Param('id') id: string, @Body() body: ForceCloseOrderDto, @Req() request: any) {
    return this.orderService.closeOrder(id, {
      tenantId: request.tenantId,
      employeeId: OrderController.principal(request),
      expectedRevision: body.expectedRevision,
      forceClose: { reason: body.reason },
    });
  }

  @Patch(':id/tip')
  @RejectApiKey() // overwrites the tip, which is money; a person only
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
