import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AllowApiKey } from '../../common/guards/jwt-auth.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { AllowBlockedLicence } from '../../common/guards/blocked-licence.decorator';
import { Idempotent } from '../../common/idempotency/idempotency.decorator';
import { PaymentService, paymentIdForIdempotencyKey } from './payment.service';
import {
  ApplyDiscountDto,
  CapturePaymentDto,
  CloseCashSessionDto,
  CreateCashMovementDto,
  CreatePaymentMethodDto,
  ListCashMovementsDto,
  ListCashSessionsDto,
  ListPaymentMethodsDto,
  ListPaymentsDto,
  OpenCashSessionDto,
  VoidPaymentDto,
} from './payment.dto';

@ApiTags('plaćanja')
@Controller('payments')
@RequireModule('payments')
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  // Payment methods
  @Post('methods')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Kreiraj način plaćanja' })
  @ApiResponse({ status: 201, description: 'Način plaćanja je kreiran' })
  async createMethod(@Body() data: CreatePaymentMethodDto, @Req() request: any) {
    // CRITICAL: Override body tenantId with authenticated tenantId from TenancyGuard,
    // same reasoning as capturePayment/openCashSession below — this handler had been
    // missing it (found while fixing listMethods next to it, same file, same defect).
    return this.paymentService.createMethod({ ...data, tenantId: request.tenantId });
  }

  @Get('methods')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Listaj načine plaćanja' })
  @ApiResponse({ status: 200, description: 'Lista načina plaćanja' })
  async listMethods(@Query() query: ListPaymentMethodsDto, @Req() request: any) {
    return this.paymentService.listMethods(request.tenantId, query.activeOnly ?? true);
  }

  // Payments
  @Post()
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.create')
  @Idempotent('payment.capture')
  @ApiOperation({ summary: 'Evidentiraj plaćanje (capture)' })
  @ApiResponse({ status: 201, description: 'Plaćanje je evidentirano' })
  async capturePayment(@Body() data: CapturePaymentDto, @Req() request: any) {
    // CRITICAL: Override body tenantId with authenticated tenantId from TenancyGuard
    // This prevents cross-tenant payment creation where an attacker in Tenant A
    // could pass tenantId: "tenant-b-id" in the body to create payments for Tenant B.
    // enforceRemaining is pinned here, after the spread, so no future DTO field
    // (or a relaxed ValidationPipe) can let an HTTP caller overpay an order.
    // Only the offline sync path records a payment past the remaining balance.
    const key = request.headers?.['idempotency-key'];
    return this.paymentService.capturePayment({
      ...data,
      tenantId: request.tenantId,
      enforceRemaining: true,
      // After a genuine expiry only an order already sent to the kitchen may be paid (finishing).
      // EXPIRED, or NONE (the parent's cancelled 'none' on the till set): both finish, never start.
      lapsedFinish: request.licence?.state === 'EXPIRED' || request.licence?.state === 'NONE',
      licence: request.licence,
      // The key (required by the interceptor) fixes the payment id: see paymentIdForIdempotencyKey.
      id: key ? paymentIdForIdempotencyKey(request.tenantId, String(key)) : undefined,
    });
  }

  @Get()
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Listaj plaćanja (pagirano)' })
  @ApiResponse({ status: 200, description: 'Lista plaćanja' })
  async listPayments(@Query() query: ListPaymentsDto, @Req() request: any) {
    // The tenant comes from TenancyGuard, never from the query. Until this was
    // added the endpoint was scoped by a client-supplied locationId alone.
    return this.paginate(
      this.paymentService.listPayments({
        locationId: query.locationId,
        tenantId: request.tenantId,
        orderId: query.orderId,
        status: query.status,
        page: query.page,
        pageSize: query.pageSize,
      }),
      this.paymentService.countPayments({
        locationId: query.locationId,
        tenantId: request.tenantId,
        orderId: query.orderId,
        status: query.status,
      }),
      query.page,
      query.pageSize
    );
  }

  // Cash sessions
  @RequireModule('cash')
  @Post('cash-sessions')
  // Opening the till shift is needed to take cash for a bill that is already open; it starts no
  // new order (the owner's "pay what is open, nothing else").
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('cash_shifts.open')
  @ApiOperation({ summary: 'Otvori kasu (cash session)' })
  @ApiResponse({ status: 201, description: 'Kasa je otvorena' })
  async openCashSession(@Body() data: OpenCashSessionDto, @Req() request: any) {
    // CRITICAL: Override body tenantId with authenticated tenantId from TenancyGuard
    // This prevents cross-tenant cash session creation where an attacker in Tenant A
    // could pass tenantId: "tenant-b-id" in the body to create sessions for Tenant B.
    return this.paymentService.openCashSession({ ...data, tenantId: request.tenantId });
  }

  @RequireModule('cash')
  @Get('cash-sessions')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Listaj kase (pagirano)' })
  @ApiResponse({ status: 200, description: 'Lista kasa' })
  async listCashSessions(@Query() query: ListCashSessionsDto, @Req() request: any) {
    return this.paginate(
      this.paymentService.listCashSessions({
        locationId: query.locationId,
        tenantId: request.tenantId,
        status: query.status,
        page: query.page,
        pageSize: query.pageSize,
      }),
      this.paymentService.countCashSessions({
        locationId: query.locationId,
        tenantId: request.tenantId,
        status: query.status,
      }),
      query.page,
      query.pageSize
    );
  }

  @RequireModule('cash')
  @Post('cash-sessions/:id/close')
  // A shift opened to settle open bills must be closable (and reconcilable) under the same lock.
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('cash_shifts.close')
  @Idempotent('cash_shift.close')
  @ApiOperation({ summary: 'Zatvori kasu' })
  @ApiResponse({ status: 200, description: 'Kasa je zatvorena' })
  @ApiResponse({
    status: 404,
    description: 'Kasa nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async closeCashSession(
    @Param('id') id: string,
    @Body() data: CloseCashSessionDto,
    @Req() request: any
  ) {
    return this.paymentService.closeCashSession(id, data, request.tenantId);
  }

  @RequireModule('cash')
  @Post('cash-sessions/:id/reconcile')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('cash_shifts.approve_difference')
  @ApiOperation({ summary: 'Usagladi kasu' })
  @ApiResponse({ status: 200, description: 'Kasa je usaglašena' })
  @ApiResponse({
    status: 404,
    description: 'Kasa nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async reconcileCashSession(@Param('id') id: string, @Req() request: any) {
    return this.paymentService.reconcileCashSession(id, request.tenantId);
  }

  // Cash movements
  @RequireModule('cash')
  @Post('cash-sessions/:id/movements')
  @RequirePermission('cash_shifts.cash_in')
  @ApiOperation({ summary: 'Evidentiraj kretanje kase (pay_in/pay_out/refund/tip)' })
  @ApiResponse({ status: 201, description: 'Kretanje je evidentirano' })
  @ApiResponse({
    status: 404,
    description: 'Kasa nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async createCashMovement(
    @Param('id') id: string,
    @Body() data: CreateCashMovementDto,
    @Req() request: any
  ) {
    return this.paymentService.createCashMovement({
      ...data,
      cashSessionId: id,
      tenantId: request.tenantId,
    });
  }

  @RequireModule('cash')
  @Get('cash-sessions/:id/movements')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Listaj kretanja kase (pagirano)' })
  @ApiResponse({ status: 200, description: 'Lista kretanja' })
  @ApiResponse({
    status: 404,
    description: 'Kasa nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async listCashMovements(
    @Param('id') id: string,
    @Query() query: ListCashMovementsDto,
    @Req() request: any
  ) {
    return this.paginate(
      this.paymentService.listCashMovements(id, {
        tenantId: request.tenantId,
        page: query.page,
        pageSize: query.pageSize,
      }),
      this.paymentService.countCashMovements(id, request.tenantId),
      query.page,
      query.pageSize
    );
  }

  // Statična pod-ruta kase; mora ostati iznad `@Get(':id')` (vidi napomenu tamo).
  @RequireModule('cash')
  @Get('cash-sessions/:id/summary')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Presek smene: očekivana gotovina, gotovina i kartica odvojeno' })
  @ApiResponse({ status: 200, description: 'Zbirovi smene u minor jedinicama' })
  @ApiResponse({
    status: 404,
    description: 'Kasa nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async getCashSessionSummary(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: any) {
    return this.paymentService.getCashSessionSummary(id, request.tenantId);
  }

  // Discounts
  @AllowApiKey() // the only payments route a key may call: a discount on an order
  @Post('discounts')
  @RequirePermission('orders.discount')
  @ApiOperation({ summary: 'Aplikuj popust' })
  @ApiResponse({ status: 201, description: 'Popust je aplikovan' })
  async applyDiscount(@Body() data: ApplyDiscountDto, @Req() request: any) {
    // CRITICAL: Override body tenantId with authenticated tenantId from TenancyGuard,
    // same reasoning as capturePayment/openCashSession above.
    return this.paymentService.applyDiscount({ ...data, tenantId: request.tenantId });
  }

  // Split bill: undo one share while the order is still open. Its own key
  // (payments.void), not payments.create — it reverses money already counted.
  // The acting employee comes from the authenticated principal, never the body.
  @Post(':id/void')
  @HttpCode(200)
  @RequirePermission('payments.void')
  @ApiOperation({ summary: 'Storniraj uplatu (pre zatvaranja računa)' })
  @ApiResponse({ status: 200, description: 'Uplata je stornirana (ponovljen storno je no-op)' })
  @ApiResponse({
    status: 404,
    description: 'Plaćanje nije pronađeno (ili ne pripada pozivaocevom tenant-u)',
  })
  @ApiResponse({ status: 409, description: 'Račun je već zatvoren — storno nije moguć' })
  async voidPayment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() data: VoidPaymentDto,
    @Req() request: any
  ) {
    const employeeId: string | undefined = request.employeeId ?? request.employee?.id;
    return this.paymentService.voidPayment(id, request.tenantId, {
      employeeId,
      reason: data.reason,
    });
  }

  // Parametrizovana ruta MORA biti posle svih statičkih ruta
  // (cash-sessions, discounts), inače bi :id presreo njihove GET pozive.
  @Get(':id')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('payments.view')
  @ApiOperation({ summary: 'Detalj plaćanja sa alokacijama' })
  @ApiResponse({ status: 200, description: 'Detalj plaćanja' })
  @ApiResponse({
    status: 404,
    description: 'Plaćanje nije pronađeno (ili ne pripada pozivaocevom tenant-u)',
  })
  async findPayment(@Param('id') id: string, @Req() request: any) {
    return this.paymentService.findPayment(id, request.tenantId);
  }

  private async paginate(
    itemsPromise: Promise<unknown[]>,
    countPromise: Promise<number>,
    page?: number,
    pageSize?: number
  ) {
    const [items, total] = await Promise.all([itemsPromise, countPromise]);
    const size = this.clampSize(pageSize);
    const current = this.clampPage(page);
    return { items, total, page: current, pageSize: size, pageCount: Math.ceil(total / size) };
  }

  private clampPage(page?: number): number {
    if (page === undefined || page === null) return 1;
    return Math.max(Math.trunc(page), 1);
  }

  private clampSize(pageSize?: number): number {
    if (pageSize === undefined || pageSize === null) return 50;
    return Math.min(Math.max(Math.trunc(pageSize), 1), 200);
  }
}
