import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { Idempotent } from '../../common/idempotency/idempotency.decorator';
import { PaymentService } from './payment.service';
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
  async createMethod(@Body() data: CreatePaymentMethodDto) {
    return this.paymentService.createMethod(data);
  }

  @Get('methods')
  @ApiOperation({ summary: 'Listaj načine plaćanja' })
  @ApiResponse({ status: 200, description: 'Lista načina plaćanja' })
  async listMethods(@Query() query: ListPaymentMethodsDto) {
    return this.paymentService.listMethods(query.tenantId, query.activeOnly ?? true);
  }

  // Payments
  @Post()
  @RequirePermission('payments.create')
  @Idempotent('payment.capture')
  @ApiOperation({ summary: 'Evidentiraj plaćanje (capture)' })
  @ApiResponse({ status: 201, description: 'Plaćanje je evidentirano' })
  async capturePayment(@Body() data: CapturePaymentDto) {
    return this.paymentService.capturePayment(data);
  }

  @Get()
  @ApiOperation({ summary: 'Listaj plaćanja (pagirano)' })
  @ApiResponse({ status: 200, description: 'Lista plaćanja' })
  async listPayments(@Query() query: ListPaymentsDto) {
    return this.paginate(
      this.paymentService.listPayments({
        locationId: query.locationId,
        orderId: query.orderId,
        status: query.status,
        page: query.page,
        pageSize: query.pageSize,
      }),
      this.paymentService.countPayments({
        locationId: query.locationId,
        orderId: query.orderId,
        status: query.status,
      }),
      query.page,
      query.pageSize,
    );
  }

  // Cash sessions
  @Post('cash-sessions')
  @RequirePermission('cash_shifts.open')
  @ApiOperation({ summary: 'Otvori kasu (cash session)' })
  @ApiResponse({ status: 201, description: 'Kasa je otvorena' })
  async openCashSession(@Body() data: OpenCashSessionDto) {
    return this.paymentService.openCashSession(data);
  }

  @Get('cash-sessions')
  @ApiOperation({ summary: 'Listaj kase (pagirano)' })
  @ApiResponse({ status: 200, description: 'Lista kasa' })
  async listCashSessions(@Query() query: ListCashSessionsDto) {
    return this.paginate(
      this.paymentService.listCashSessions(query.locationId, query.status, query.page, query.pageSize),
      this.paymentService.countCashSessions(query.locationId, query.status),
      query.page,
      query.pageSize,
    );
  }

  @Post('cash-sessions/:id/close')
  @RequirePermission('cash_shifts.close')
  @Idempotent('cash_shift.close')
  @ApiOperation({ summary: 'Zatvori kasu' })
  @ApiResponse({ status: 200, description: 'Kasa je zatvorena' })
  async closeCashSession(
    @Param('id') id: string,
    @Body() data: CloseCashSessionDto,
  ) {
    return this.paymentService.closeCashSession(id, data);
  }

  @Post('cash-sessions/:id/reconcile')
  @RequirePermission('cash_shifts.approve_difference')
  @ApiOperation({ summary: 'Usagladi kasu' })
  @ApiResponse({ status: 200, description: 'Kasa je usaglašena' })
  async reconcileCashSession(@Param('id') id: string) {
    return this.paymentService.reconcileCashSession(id);
  }

  // Cash movements
  @Post('cash-sessions/:id/movements')
  @RequirePermission('cash_shifts.cash_in')
  @ApiOperation({ summary: 'Evidentiraj kretanje kase (pay_in/pay_out/refund/tip)' })
  @ApiResponse({ status: 201, description: 'Kretanje je evidentirano' })
  async createCashMovement(
    @Param('id') id: string,
    @Body() data: CreateCashMovementDto,
  ) {
    return this.paymentService.createCashMovement({ ...data, cashSessionId: id });
  }

  @Get('cash-sessions/:id/movements')
  @ApiOperation({ summary: 'Listaj kretanja kase (pagirano)' })
  @ApiResponse({ status: 200, description: 'Lista kretanja' })
  async listCashMovements(
    @Param('id') id: string,
    @Query() query: ListCashMovementsDto,
  ) {
    return this.paginate(
      this.paymentService.listCashMovements(id, query.page, query.pageSize),
      this.paymentService.countCashMovements(id),
      query.page,
      query.pageSize,
    );
  }

  // Discounts
  @Post('discounts')
  @RequirePermission('orders.discount')
  @ApiOperation({ summary: 'Aplikuj popust' })
  @ApiResponse({ status: 201, description: 'Popust je aplikovan' })
  async applyDiscount(@Body() data: ApplyDiscountDto) {
    return this.paymentService.applyDiscount(data);
  }

  // Parametrizovana ruta MORA biti posle svih statičkih ruta
  // (cash-sessions, discounts), inače bi :id presreo njihove GET pozive.
  @Get(':id')
  @ApiOperation({ summary: 'Detalj plaćanja sa alokacijama' })
  @ApiResponse({ status: 200, description: 'Detalj plaćanja' })
  async findPayment(@Param('id') id: string) {
    return this.paymentService.findPayment(id);
  }

  private async paginate(
    itemsPromise: Promise<unknown[]>,
    countPromise: Promise<number>,
    page?: number,
    pageSize?: number,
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