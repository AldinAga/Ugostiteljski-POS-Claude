import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { InventoryService } from './inventory.service';
import { SetStockCountLineDto, UpdatePurchaseOrderDto } from './inventory.dto';

/**
 * `/inventory` — sve rute su tenant-scoped preko normalnog
 * JwtAuthGuard/TenancyGuard/PermissionGuard lanca. `request.tenantId` dolazi iz
 * autentifikovanog konteksta (JWT / x-tenant-id koji JwtAuthGuard unakrsno
 * proverava), NIKAD iz query/body parametra.
 *
 * CRITICAL: ranije je svaki handler ovde uzimao tenant iz `@Query('tenantId')`
 * ili `body.tenantId`. TenancyGuard rešava `request.tenantId` iz header-a PRE
 * query-ja, pa je napadač sa validnim sopstvenim `x-tenant-id` header-om (guard
 * prolazi) mogao poslati `?tenantId=<tudji tenant>` i pročitati/izmeniti tudje
 * zalihe, nabavne cene i uslove dobavljača. Query/body `tenantId` se sada
 * IGNORIŠE — nije "validiran", nego zamenjen autentifikovanom vrednošću, isto
 * kao u orders/payments/devices/catalog/employees modulima.
 */
@ApiTags('inventory')
// Stock, warehouses and counts are 'inventory'; suppliers, purchase orders and goods receipts
// override it with 'procurement' per handler (procurement depends on inventory, so a
// procurement route still needs both on the licence).
@RequireModule('inventory')
@Controller('inventory')
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  // ============================================
  // Units of Measure
  // ============================================

  @Post('units-of-measure')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Create a unit of measure' })
  @ApiResponse({ status: 201, description: 'Unit of measure created successfully' })
  createUnitOfMeasure(
    @Body()
    data: {
      code: string;
      name: string;
      abbreviation: string;
      type?: string;
      baseUnitId?: string;
      conversionFactorToBase?: number;
      isBaseUnit?: boolean;
    },
    @Req() request: any
  ) {
    return this.inventoryService.createUnitOfMeasure({ ...data, tenantId: request.tenantId });
  }

  @Get('units-of-measure')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  // Deliberately NOT paginated, and deliberately no longer claiming to be.
  // This endpoint used to declare `page` and `limit` in its OpenAPI contract and
  // bind them as parameters, then drop them on the floor: a client that read the
  // spec, sent `?page=3&limit=50` and got the full list back had no way to tell.
  // A silent lie in a published contract is worse than an absent feature.
  // Units of measure are a small reference table (gram, litar, komad...), so the
  // fix is to stop promising pagination rather than to add it -- unlike
  // `GET /inventory/products` below, which really does page.
  @ApiOperation({ summary: 'List units of measure (unpaginated reference data)' })
  @ApiResponse({ status: 200, description: 'List of units of measure' })
  listUnitsOfMeasure(@Req() request: any, @Query('activeOnly') activeOnly?: boolean) {
    return this.inventoryService.listUnitsOfMeasure(
      request.tenantId,
      activeOnly ? activeOnly : undefined
    );
  }

  @Get('units-of-measure/:id')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'Get a unit of measure by ID' })
  @ApiResponse({ status: 200, description: 'Unit of measure found' })
  @ApiResponse({
    status: 404,
    description: 'Unit of measure not found (or does not belong to the caller tenant)',
  })
  getUnitOfMeasure(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.getUnitOfMeasure(id, request.tenantId);
  }

  @Patch('units-of-measure/:id')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Update a unit of measure' })
  @ApiResponse({ status: 200, description: 'Unit of measure updated successfully' })
  @ApiResponse({
    status: 404,
    description: 'Unit of measure not found (or does not belong to the caller tenant)',
  })
  updateUnitOfMeasure(
    @Param('id') id: string,
    @Body()
    data: {
      name?: string;
      abbreviation?: string;
      conversionFactorToBase?: number;
      isBaseUnit?: boolean;
      isActive?: boolean;
    },
    @Req() request: any
  ) {
    return this.inventoryService.updateUnitOfMeasure(id, request.tenantId, data);
  }

  @Delete('units-of-measure/:id')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Delete a unit of measure' })
  @ApiResponse({ status: 200, description: 'Unit of measure deleted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Unit of measure not found (or does not belong to the caller tenant)',
  })
  deleteUnitOfMeasure(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.deleteUnitOfMeasure(id, request.tenantId);
  }

  // ============================================
  // Warehouses
  // ============================================

  @Post('warehouses')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Create a warehouse' })
  @ApiResponse({ status: 201, description: 'Warehouse created successfully' })
  createWarehouse(
    @Body()
    data: {
      name: string;
      code: string;
      locationId?: string;
      isActive?: boolean;
    },
    @Req() request: any
  ) {
    return this.inventoryService.createWarehouse({ ...data, tenantId: request.tenantId });
  }

  @Get('warehouses')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'List warehouses' })
  @ApiResponse({ status: 200, description: 'List of warehouses' })
  listWarehouses(@Req() request: any) {
    return this.inventoryService.listWarehouses(request.tenantId);
  }

  @Get('warehouses/:id')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'Get a warehouse by ID' })
  @ApiResponse({ status: 200, description: 'Warehouse found' })
  @ApiResponse({
    status: 404,
    description: 'Warehouse not found (or does not belong to the caller tenant)',
  })
  getWarehouse(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.getWarehouse(id, request.tenantId);
  }

  @Patch('warehouses/:id')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Update a warehouse' })
  @ApiResponse({ status: 200, description: 'Warehouse updated successfully' })
  @ApiResponse({
    status: 404,
    description: 'Warehouse not found (or does not belong to the caller tenant)',
  })
  updateWarehouse(
    @Param('id') id: string,
    @Body()
    data: {
      name?: string;
      code?: string;
      locationId?: string;
      isActive?: boolean;
    },
    @Req() request: any
  ) {
    return this.inventoryService.updateWarehouse(id, request.tenantId, data);
  }

  @Put('warehouses/:id/default')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Make a warehouse the default one of its location' })
  @ApiResponse({ status: 200, description: 'Warehouse is now the default of its location' })
  @ApiResponse({
    status: 404,
    description: 'Warehouse not found (or does not belong to the caller tenant)',
  })
  setDefaultWarehouse(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.setDefaultWarehouse(id, request.tenantId);
  }

  @Delete('warehouses/:id')
  @RequirePermission('inventory.settings.manage')
  @ApiOperation({ summary: 'Delete a warehouse' })
  @ApiResponse({ status: 200, description: 'Warehouse deleted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Warehouse not found (or does not belong to the caller tenant)',
  })
  deleteWarehouse(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.deleteWarehouse(id, request.tenantId);
  }

  // ============================================
  // Suppliers
  // ============================================

  @RequireModule('procurement')
  @Post('suppliers')
  @RequirePermission('procurement.supplier.create')
  @ApiOperation({ summary: 'Create a supplier' })
  @ApiResponse({ status: 201, description: 'Supplier created successfully' })
  createSupplier(
    @Body()
    data: {
      name: string;
      code: string;
      contactEmail?: string;
      phone?: string;
      address?: string;
    },
    @Req() request: any
  ) {
    return this.inventoryService.createSupplier({ ...data, tenantId: request.tenantId });
  }

  @RequireModule('procurement')
  @Get('suppliers')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'List suppliers' })
  @ApiResponse({ status: 200, description: 'List of suppliers' })
  listSuppliers(@Req() request: any) {
    return this.inventoryService.listSuppliers(request.tenantId);
  }

  @RequireModule('procurement')
  @Get('suppliers/:id')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'Get a supplier by ID' })
  @ApiResponse({ status: 200, description: 'Supplier found' })
  @ApiResponse({
    status: 404,
    description: 'Supplier not found (or does not belong to the caller tenant)',
  })
  getSupplier(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.getSupplier(id, request.tenantId);
  }

  @RequireModule('procurement')
  @Patch('suppliers/:id')
  @RequirePermission('procurement.supplier.update')
  @ApiOperation({ summary: 'Update a supplier' })
  @ApiResponse({ status: 200, description: 'Supplier updated successfully' })
  @ApiResponse({
    status: 404,
    description: 'Supplier not found (or does not belong to the caller tenant)',
  })
  updateSupplier(
    @Param('id') id: string,
    @Body()
    data: {
      name?: string;
      code?: string;
      contactEmail?: string;
      phone?: string;
      address?: string;
    },
    @Req() request: any
  ) {
    return this.inventoryService.updateSupplier(id, request.tenantId, data);
  }

  @RequireModule('procurement')
  @Delete('suppliers/:id')
  @RequirePermission('procurement.supplier.update')
  @ApiOperation({ summary: 'Delete a supplier' })
  @ApiResponse({ status: 200, description: 'Supplier deleted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Supplier not found (or does not belong to the caller tenant)',
  })
  deleteSupplier(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.deleteSupplier(id, request.tenantId);
  }

  // ============================================
  // Inventory Products
  // ============================================

  @Post('products')
  @RequirePermission('inventory.item.create')
  @ApiOperation({ summary: 'Create an inventory product' })
  @ApiResponse({ status: 201, description: 'Inventory product created successfully' })
  createInventoryProduct(
    @Body()
    data: {
      name: string;
      sku?: string;
      barcode?: string;
      category?: string;
      description?: string;
      purchasePriceMinor: number;
      defaultCostMinor: number;
      reorderLevel?: number;
      unitOfMeasureId: string;
      isActive?: boolean;
      isPerishable?: boolean;
      isTracked?: boolean;
    },
    @Req() request: any
  ) {
    return this.inventoryService.createInventoryProduct({ ...data, tenantId: request.tenantId });
  }

  @Get('products')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'category', required: false, type: String })
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List inventory products' })
  @ApiResponse({ status: 200, description: 'List of inventory products' })
  listInventoryProducts(
    @Req() request: any,
    @Query('category') category?: string,
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number
  ) {
    return this.inventoryService.listInventoryProducts(request.tenantId, {
      category,
      activeOnly,
      page,
      limit,
    });
  }

  @Get('products/:id')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'Get an inventory product by ID' })
  @ApiResponse({ status: 200, description: 'Inventory product found' })
  @ApiResponse({
    status: 404,
    description: 'Inventory product not found (or does not belong to the caller tenant)',
  })
  getInventoryProduct(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.getInventoryProduct(id, request.tenantId);
  }

  @Patch('products/:id')
  @RequirePermission('inventory.item.update')
  @ApiOperation({ summary: 'Update an inventory product' })
  @ApiResponse({ status: 200, description: 'Inventory product updated successfully' })
  @ApiResponse({
    status: 404,
    description: 'Inventory product not found (or does not belong to the caller tenant)',
  })
  updateInventoryProduct(
    @Param('id') id: string,
    @Body()
    data: {
      name?: string;
      sku?: string;
      barcode?: string;
      category?: string;
      description?: string;
      purchasePriceMinor?: number;
      defaultCostMinor?: number;
      reorderLevel?: number;
      unitOfMeasureId?: string;
      isActive?: boolean;
      isPerishable?: boolean;
      isTracked?: boolean;
    },
    @Req() request: any
  ) {
    return this.inventoryService.updateInventoryProduct(id, request.tenantId, data);
  }

  @Delete('products/:id')
  @RequirePermission('inventory.item.deactivate')
  @ApiOperation({ summary: 'Delete an inventory product' })
  @ApiResponse({ status: 200, description: 'Inventory product deleted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Inventory product not found (or does not belong to the caller tenant)',
  })
  deleteInventoryProduct(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.deleteInventoryProduct(id, request.tenantId);
  }

  // ============================================
  // Inventory Levels
  // ============================================

  @Post('products/:id/opening-balance')
  @RequirePermission('inventory.opening_balance.create')
  @ApiOperation({ summary: 'Set opening balance for a product' })
  @ApiResponse({ status: 200, description: 'Opening balance set successfully' })
  @ApiResponse({
    status: 404,
    description: 'Inventory product not found (or does not belong to the caller tenant)',
  })
  setOpeningBalance(
    @Param('id') id: string,
    @Body()
    data: {
      warehouseId: string;
      quantityOnHand: number;
      costMinor?: number;
    },
    @Req() request: any
  ) {
    return this.inventoryService.setOpeningBalance(id, request.tenantId, data);
  }

  // ============================================
  // Inventory Movements
  // ============================================

  @Post('movements/adjustment')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Record an inventory adjustment' })
  @ApiResponse({ status: 201, description: 'Inventory adjustment recorded successfully' })
  recordAdjustment(
    @Body()
    data: {
      inventoryProductId: string;
      warehouseId: string;
      quantityDelta: number;
      reason: string;
    },
    @Req() request: any
  ) {
    return this.inventoryService.recordAdjustment({ ...data, tenantId: request.tenantId });
  }

  @Post('movements/wastage')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Record inventory wastage' })
  @ApiResponse({ status: 201, description: 'Inventory wastage recorded successfully' })
  recordWastage(
    @Body()
    data: {
      inventoryProductId: string;
      warehouseId: string;
      quantityWasted: number;
      reason: string;
    },
    @Req() request: any
  ) {
    return this.inventoryService.recordWastage({ ...data, tenantId: request.tenantId });
  }

  @Post('movements/transfer')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Record inventory transfer' })
  @ApiResponse({ status: 201, description: 'Inventory transfer recorded successfully' })
  recordTransfer(
    @Body()
    data: {
      inventoryProductId: string;
      quantity: number;
      fromWarehouseId: string;
      toWarehouseId: string;
    },
    @Req() request: any
  ) {
    return this.inventoryService.recordTransfer({ ...data, tenantId: request.tenantId });
  }

  @Get('movements')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'inventoryProductId', required: false, type: String })
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiQuery({ name: 'type', required: false, type: String })
  @ApiOperation({ summary: 'List inventory movements' })
  @ApiResponse({ status: 200, description: 'List of inventory movements' })
  listInventoryMovements(
    @Req() request: any,
    @Query('inventoryProductId') inventoryProductId?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('type') type?: string
  ) {
    return this.inventoryService.inventoryMovements(request.tenantId, {
      inventoryProductId,
      warehouseId,
      type,
    });
  }

  // ============================================
  // Product Ingredients
  // ============================================

  @Put('products/:id/ingredients')
  @RequirePermission('inventory.item.update')
  @ApiOperation({ summary: 'Upsert product ingredients' })
  @ApiResponse({ status: 200, description: 'Product ingredients updated successfully' })
  @ApiResponse({
    status: 404,
    description: 'Product or ingredient not found (or does not belong to the caller tenant)',
  })
  upsertProductIngredients(
    @Param('id') id: string,
    @Body()
    data: {
      ingredients: Array<{ ingredientId: string; quantity: number }>;
    },
    @Req() request: any
  ) {
    // This body is an inline type, so ValidationPipe does not check it. Express 5 leaves req.body
    // undefined when the request has none, and the service would iterate undefined: a 500, not a 400.
    if (!Array.isArray(data?.ingredients)) {
      throw new BadRequestException('ingredients must be an array');
    }
    return this.inventoryService.upsertProductIngredients({
      tenantId: request.tenantId,
      productId: id,
      ingredients: data.ingredients,
    });
  }

  // ============================================
  // Purchase Orders
  // ============================================

  @RequireModule('procurement')
  @Post('purchase-orders')
  @RequirePermission('procurement.po.create')
  @ApiOperation({ summary: 'Create a purchase order' })
  @ApiResponse({ status: 201, description: 'Purchase order created successfully' })
  createPurchaseOrder(
    @Body()
    data: {
      supplierId?: string;
      warehouseId?: string;
      expectedDeliveryDate?: Date;
      note?: string;
      lines: Array<{
        inventoryProductId: string;
        quantity: number;
        unitCostMinor: number;
      }>;
    },
    @Req() request: any
  ) {
    return this.inventoryService.createPurchaseOrder({ ...data, tenantId: request.tenantId });
  }

  @RequireModule('procurement')
  @Get('purchase-orders')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'supplierId', required: false, type: String })
  @ApiOperation({ summary: 'List purchase orders' })
  @ApiResponse({ status: 200, description: 'List of purchase orders' })
  listPurchaseOrders(
    @Req() request: any,
    @Query('status') status?: string,
    @Query('supplierId') supplierId?: string
  ) {
    return this.inventoryService.listPurchaseOrders(request.tenantId, { status, supplierId });
  }

  @RequireModule('procurement')
  @Get('purchase-orders/:id')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'Get a purchase order by ID' })
  @ApiResponse({ status: 200, description: 'Purchase order found' })
  @ApiResponse({
    status: 404,
    description: 'Purchase order not found (or does not belong to the caller tenant)',
  })
  getPurchaseOrder(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.getPurchaseOrder(id, request.tenantId);
  }

  @RequireModule('procurement')
  @Patch('purchase-orders/:id')
  @RequirePermission('procurement.po.update_draft')
  @ApiOperation({ summary: 'Update a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order updated successfully' })
  @ApiResponse({
    status: 404,
    description: 'Purchase order not found (or does not belong to the caller tenant)',
  })
  updatePurchaseOrder(
    @Param('id') id: string,
    @Body() data: UpdatePurchaseOrderDto,
    @Req() request: any
  ) {
    return this.inventoryService.updatePurchaseOrder(id, request.tenantId, data);
  }

  @RequireModule('procurement')
  @Delete('purchase-orders/:id')
  @RequirePermission('procurement.po.cancel')
  @ApiOperation({ summary: 'Delete a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order deleted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Purchase order not found (or does not belong to the caller tenant)',
  })
  deletePurchaseOrder(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.deletePurchaseOrder(id, request.tenantId);
  }

  @RequireModule('procurement')
  @Patch('purchase-orders/:id/submit')
  @RequirePermission('procurement.po.submit')
  @ApiOperation({ summary: 'Submit a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order submitted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Purchase order not found (or does not belong to the caller tenant)',
  })
  submitPurchaseOrder(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.submitPurchaseOrder(id, request.tenantId);
  }

  @RequireModule('procurement')
  @Patch('purchase-orders/:id/receive')
  @RequirePermission('procurement.goods_receipt.post')
  @ApiOperation({ summary: 'Receive goods from a purchase order' })
  @ApiResponse({ status: 200, description: 'Goods received successfully' })
  @ApiResponse({
    status: 404,
    description: 'Purchase order not found (or does not belong to the caller tenant)',
  })
  receivePurchaseOrder(
    @Param('id') id: string,
    @Body()
    data: {
      warehouseId: string;
      receivedByLine: Record<string, number>;
    },
    @Req() request: any
  ) {
    return this.inventoryService.receivePurchaseOrder(id, request.tenantId, data);
  }

  @RequireModule('procurement')
  @Patch('purchase-orders/:id/cancel')
  @RequirePermission('procurement.po.cancel')
  @ApiOperation({ summary: 'Cancel a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order cancelled successfully' })
  @ApiResponse({
    status: 404,
    description: 'Purchase order not found (or does not belong to the caller tenant)',
  })
  cancelPurchaseOrder(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.cancelPurchaseOrder(id, request.tenantId);
  }

  // ============================================
  // Stock Receipts
  // ============================================

  @RequireModule('procurement')
  @Post('stock-receipts')
  @RequirePermission('procurement.goods_receipt.create')
  @ApiOperation({ summary: 'Create a stock receipt' })
  @ApiResponse({ status: 201, description: 'Stock receipt created successfully' })
  createStockReceipt(
    @Body()
    data: {
      warehouseId: string;
      purchaseOrderId?: string;
      supplierId?: string;
      totalMinor: number;
    },
    @Req() request: any
  ) {
    return this.inventoryService.createStockReceipt({ ...data, tenantId: request.tenantId });
  }

  @RequireModule('procurement')
  @Patch('stock-receipts/:id/post')
  @RequirePermission('procurement.goods_receipt.post')
  @ApiOperation({ summary: 'Post a stock receipt' })
  @ApiResponse({ status: 200, description: 'Stock receipt posted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Stock receipt not found (or does not belong to the caller tenant)',
  })
  postStockReceipt(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.postStockReceipt(id, request.tenantId);
  }

  @RequireModule('procurement')
  @Get('stock-receipts')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiOperation({ summary: 'List stock receipts' })
  @ApiResponse({ status: 200, description: 'List of stock receipts' })
  listStockReceipts(@Req() request: any, @Query('status') status?: string) {
    return this.inventoryService.listStockReceipts(request.tenantId, { status });
  }

  // ============================================
  // Stock Counts
  // ============================================

  @Post('stock-counts')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Create a stock count' })
  @ApiResponse({ status: 201, description: 'Stock count created successfully' })
  createStockCount(@Body() data: { warehouseId: string; note?: string }, @Req() request: any) {
    return this.inventoryService.createStockCount({ ...data, tenantId: request.tenantId });
  }

  @Get('stock-counts/:id')
  @RequirePermission('inventory.stock.read')
  @ApiOperation({ summary: 'Get a stock count by ID, with its lines' })
  @ApiResponse({
    status: 200,
    description:
      'Stock count with `lines`: [{ id, inventoryProductId, name, sku, systemQuantity, countedQuantity, variance, note }]',
  })
  @ApiResponse({
    status: 404,
    description: 'Stock count not found (or does not belong to the caller tenant)',
  })
  getStockCount(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.getStockCountWithLines(id, request.tenantId);
  }

  @Patch('stock-counts/:id/start')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Start counting: draft -> in_progress' })
  @ApiResponse({ status: 200, description: 'Stock count is now in progress' })
  @ApiResponse({
    status: 404,
    description: 'Stock count not found, not a draft, or not the caller tenant',
  })
  startStockCount(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.startStockCount(id, request.tenantId);
  }

  @Get('stock-counts')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiOperation({ summary: 'List stock counts' })
  @ApiResponse({ status: 200, description: 'List of stock counts' })
  listStockCounts(
    @Req() request: any,
    @Query('warehouseId') warehouseId?: string,
    @Query('status') status?: string
  ) {
    return this.inventoryService.listStockCounts(request.tenantId, { warehouseId, status });
  }

  @Patch('stock-counts/:id/set-line')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Set a stock count line' })
  @ApiResponse({ status: 200, description: 'Stock count line set successfully' })
  @ApiResponse({
    status: 404,
    description: 'Stock count not found (or does not belong to the caller tenant)',
  })
  setStockCountLine(
    @Param('id') stockCountId: string,
    @Body() data: SetStockCountLineDto,
    @Req() request: any
  ) {
    return this.inventoryService.setStockCountLine(
      stockCountId,
      crypto.randomUUID(),
      request.tenantId,
      data
    );
  }

  @Patch('stock-counts/:id/complete')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Complete a stock count' })
  @ApiResponse({ status: 200, description: 'Stock count completed successfully' })
  @ApiResponse({
    status: 404,
    description: 'Stock count not found (or does not belong to the caller tenant)',
  })
  completeStockCount(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.completeStockCount(id, request.tenantId);
  }

  @Patch('stock-counts/:id/post')
  @RequirePermission('inventory.adjustment.create')
  @ApiOperation({ summary: 'Post a stock count' })
  @ApiResponse({ status: 200, description: 'Stock count posted successfully' })
  @ApiResponse({
    status: 404,
    description: 'Stock count not found (or does not belong to the caller tenant)',
  })
  postStockCount(@Param('id') id: string, @Req() request: any) {
    return this.inventoryService.postStockCount(id, request.tenantId);
  }

  // ============================================
  // Reorder Report
  // ============================================

  @Get('reorder-report')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiOperation({ summary: 'Get reorder report' })
  @ApiResponse({ status: 200, description: 'Reorder report retrieved successfully' })
  getReorderReport(@Req() request: any, @Query('warehouseId') warehouseId?: string) {
    return this.inventoryService.getReorderReport(request.tenantId, warehouseId);
  }

  // ============================================
  // Stock Levels (Lager dashboard)
  // ============================================

  @Get('stock-levels')
  @RequirePermission('inventory.stock.read')
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiQuery({ name: 'category', required: false, type: String })
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiOperation({
    summary:
      'Get stock levels for every product (aggregated across warehouses unless warehouseId is given)',
  })
  @ApiResponse({ status: 200, description: 'Stock levels retrieved successfully' })
  getStockLevels(
    @Req() request: any,
    @Query('warehouseId') warehouseId?: string,
    @Query('category') category?: string,
    @Query('activeOnly') activeOnly?: string
  ) {
    return this.inventoryService.getStockLevels(request.tenantId, {
      warehouseId,
      category,
      activeOnly: activeOnly === undefined ? undefined : activeOnly !== 'false',
    });
  }
}
