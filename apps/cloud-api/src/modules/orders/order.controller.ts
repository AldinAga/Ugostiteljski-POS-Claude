import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { Idempotent } from '../../common/idempotency/idempotency.decorator';
import { OrderService } from './order.service';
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
  constructor(private readonly orderService: OrderService) {}

  @Post()
  @RequirePermission('orders.create')
  @Idempotent('order.create')
  @ApiOperation({ summary: 'Kreiraj novu narudžbu' })
  @ApiResponse({ status: 201, description: 'Narudžba je uspešno kreirana' })
  async create(@Body() data: CreateOrderDto) {
    return this.orderService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'Listaj narudžbe za lokaciju' })
  @ApiResponse({ status: 200, description: 'Lista narudžbi' })
  async list(@Query() query: ListOrdersDto) {
    return this.orderService.list(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Detalj narudžbe sa stavkama' })
  @ApiResponse({ status: 200, description: 'Detalj narudžbe' })
  async findById(@Param('id') id: string) {
    return this.orderService.findById(id);
  }

  @Post(':id/items')
  @RequirePermission('orders.add_item')
  @ApiOperation({ summary: 'Dodaj stavku u narudžbu' })
  @ApiResponse({ status: 201, description: 'Stavka je dodata' })
  async addItem(
    @Param('id') id: string,
    @Body() body: AddOrderItemDto,
  ) {
    const { employeeId, expectedRevision, ...item } = body;
    return this.orderService.addItem(id, item, employeeId, expectedRevision);
  }

  @Post(':id/send-to-kitchen')
  @RequirePermission('orders.send')
  @Idempotent('order.send')
  @ApiOperation({ summary: 'Pošalji stavke u kuhinju' })
  @ApiResponse({ status: 200, description: 'Stavke su poslate u kuhinju' })
  async sendToKitchen(
    @Param('id') id: string,
    @Body() body: SendToKitchenDto,
  ) {
    return this.orderService.sendItemsToKitchen(id, body.itemIds, body.employeeId, body.expectedRevision);
  }

  @Patch(':id/status')
  @RequirePermission('orders.send')
  @ApiOperation({ summary: 'Promeni status narudžbe' })
  @ApiResponse({ status: 200, description: 'Status narudžbe je promenjen' })
  async changeStatus(
    @Param('id') id: string,
    @Body() body: ChangeOrderStatusDto,
  ) {
    return this.orderService.changeStatus(id, body.status, body.employeeId, body.note, body.expectedRevision);
  }

  @Patch(':id/items/:itemId/void')
  @RequirePermission('orders.cancel_sent_item')
  @ApiOperation({ summary: 'Poništi stavku narudžbe' })
  @ApiResponse({ status: 200, description: 'Stavka je poništena' })
  async voidItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: VoidOrderItemDto,
  ) {
    return this.orderService.voidItem(id, itemId, body.reason, body.employeeId, body.expectedRevision);
  }

  @Patch(':id/items/:itemId/quantity')
  @RequirePermission('orders.add_item')
  @ApiOperation({ summary: 'Izmeni količinu stavke (i pošalji KDS delta event ako je već poslata)' })
  @ApiResponse({ status: 200, description: 'Količina stavke je izmenjena' })
  async updateItemQuantity(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: UpdateItemQuantityDto,
  ) {
    return this.orderService.updateItemQuantity(id, itemId, body.quantity, body.employeeId, body.expectedRevision);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.cancel_order')
  @ApiOperation({ summary: 'Otkaži narudžbu' })
  @ApiResponse({ status: 200, description: 'Narudžba je otkazana' })
  async cancel(@Param('id') id: string, @Body() body: CancelOrderDto) {
    return this.orderService.cancelOrder(id, body.employeeId, body.reason, body.expectedRevision);
  }

  @Post(':id/close')
  @RequirePermission('orders.send')
  @ApiOperation({ summary: 'Zatvori narudžbu' })
  @ApiResponse({ status: 200, description: 'Narudžba je zatvorena' })
  async close(@Param('id') id: string, @Body() body: CloseOrderDto) {
    return this.orderService.closeOrder(id, body.employeeId, body.expectedRevision);
  }

  @Patch(':id/tip')
  @RequirePermission('orders.add_item')
  @ApiOperation({ summary: 'Ažuriraj napojnicu' })
  @ApiResponse({ status: 200, description: 'Napojnica je ažurirana' })
  async setTip(@Param('id') id: string, @Body() body: SetTipDto) {
    return this.orderService.setTip(id, body.tipMinor, body.expectedRevision);
  }
}
