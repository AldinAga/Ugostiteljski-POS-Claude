import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { InventoryService } from './inventory.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TenantGuard } from '../auth/tenant.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';

@ApiTags('inventory')
@Controller('inventory')
@UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  // ============================================
  // Units of Measure
  // ============================================

  @Post('units-of-measure')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Create a unit of measure' })
  @ApiResponse({ status: 201, description: 'Unit of measure created successfully' })
  createUnitOfMeasure(@Body() data: {
    tenantId: string;
    code: string;
    name: string;
    abbreviation: string;
    type?: string;
    baseUnitId?: string;
    conversionFactorToBase?: number;
    isBaseUnit?: boolean;
  }) {
    return this.inventoryService.createUnitOfMeasure(data);
  }

  @Get('units-of-measure')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List units of measure' })
  @ApiResponse({ status: 200, description: 'List of units of measure' })
  listUnitsOfMeasure(
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.inventoryService.listUnitsOfMeasure(activeOnly ? activeOnly : undefined);
  }

  @Get('units-of-measure/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'Get a unit of measure by ID' })
  @ApiResponse({ status: 200, description: 'Unit of measure found' })
  getUnitOfMeasure(@Param('id') id: string, @Query('tenantId') tenantId?: string) {
    return this.inventoryService.getUnitOfMeasure(id, tenantId);
  }

  @Patch('units-of-measure/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Update a unit of measure' })
  @ApiResponse({ status: 200, description: 'Unit of measure updated successfully' })
  updateUnitOfMeasure(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      name?: string;
      abbreviation?: string;
      conversionFactorToBase?: number;
      isBaseUnit?: boolean;
      isActive?: boolean;
    },
  ) {
    return this.inventoryService.updateUnitOfMeasure(id, tenantId, data);
  }

  @Delete('units-of-measure/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Delete a unit of measure' })
  @ApiResponse({ status: 200, description: 'Unit of measure deleted successfully' })
  deleteUnitOfMeasure(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.deleteUnitOfMeasure(id, tenantId);
  }

  // ============================================
  // Warehouses
  // ============================================

  @Post('warehouses')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Create a warehouse' })
  @ApiResponse({ status: 201, description: 'Warehouse created successfully' })
  createWarehouse(@Body() data: {
    tenantId: string;
    name: string;
    code: string;
    locationId?: string;
    isActive?: boolean;
  }) {
    return this.inventoryService.createWarehouse(data);
  }

  @Get('warehouses')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'List warehouses' })
  @ApiResponse({ status: 200, description: 'List of warehouses' })
  listWarehouses(@Query('tenantId') tenantId: string) {
    return this.inventoryService.listWarehouses(tenantId);
  }

  @Get('warehouses/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'Get a warehouse by ID' })
  @ApiResponse({ status: 200, description: 'Warehouse found' })
  getWarehouse(@Param('id') id: string, @Query('tenantId') tenantId?: string) {
    return this.inventoryService.getWarehouse(id, tenantId);
  }

  @Patch('warehouses/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Update a warehouse' })
  @ApiResponse({ status: 200, description: 'Warehouse updated successfully' })
  updateWarehouse(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      name?: string;
      code?: string;
      locationId?: string;
      isActive?: boolean;
    },
  ) {
    return this.inventoryService.updateWarehouse(id, tenantId, data);
  }

  @Delete('warehouses/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Delete a warehouse' })
  @ApiResponse({ status: 200, description: 'Warehouse deleted successfully' })
  deleteWarehouse(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.deleteWarehouse(id, tenantId);
  }

  // ============================================
  // Suppliers
  // ============================================

  @Post('suppliers')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Create a supplier' })
  @ApiResponse({ status: 201, description: 'Supplier created successfully' })
  createSupplier(@Body() data: {
    tenantId: string;
    name: string;
    code: string;
    contactEmail?: string;
    phone?: string;
    address?: string;
  }) {
    return this.inventoryService.createSupplier(data);
  }

  @Get('suppliers')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'List suppliers' })
  @ApiResponse({ status: 200, description: 'List of suppliers' })
  listSuppliers(@Query('tenantId') tenantId: string) {
    return this.inventoryService.listSuppliers(tenantId);
  }

  @Get('suppliers/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'Get a supplier by ID' })
  @ApiResponse({ status: 200, description: 'Supplier found' })
  getSupplier(@Param('id') id: string, @Query('tenantId') tenantId?: string) {
    return this.inventoryService.getSupplier(id, tenantId);
  }

  @Patch('suppliers/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Update a supplier' })
  @ApiResponse({ status: 200, description: 'Supplier updated successfully' })
  updateSupplier(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      name?: string;
      code?: string;
      contactEmail?: string;
      phone?: string;
      address?: string;
    },
  ) {
    return this.inventoryService.updateSupplier(id, tenantId, data);
  }

  @Delete('suppliers/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Delete a supplier' })
  @ApiResponse({ status: 200, description: 'Supplier deleted successfully' })
  deleteSupplier(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.deleteSupplier(id, tenantId);
  }

  // ============================================
  // Inventory Products
  // ============================================

  @Post('products')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Create an inventory product' })
  @ApiResponse({ status: 201, description: 'Inventory product created successfully' })
  createInventoryProduct(@Body() data: {
    tenantId: string;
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
  }) {
    return this.inventoryService.createInventoryProduct(data);
  }

  @Get('products')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'category', required: false, type: String })
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List inventory products' })
  @ApiResponse({ status: 200, description: 'List of inventory products' })
  listInventoryProducts(
    @Query('category') category?: string,
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.inventoryService.listInventoryProducts(activeOnly ? activeOnly : undefined);
  }

  @Get('products/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'Get an inventory product by ID' })
  @ApiResponse({ status: 200, description: 'Inventory product found' })
  getInventoryProduct(@Param('id') id: string, @Query('tenantId') tenantId?: string) {
    return this.inventoryService.getInventoryProduct(id, tenantId);
  }

  @Patch('products/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Update an inventory product' })
  @ApiResponse({ status: 200, description: 'Inventory product updated successfully' })
  updateInventoryProduct(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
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
  ) {
    return this.inventoryService.updateInventoryProduct(id, tenantId, data);
  }

  @Delete('products/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Delete an inventory product' })
  @ApiResponse({ status: 200, description: 'Inventory product deleted successfully' })
  deleteInventoryProduct(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.deleteInventoryProduct(id, tenantId);
  }

  // ============================================
  // Inventory Levels
  // ============================================

  @Post('products/:id/opening-balance')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Set opening balance for a product' })
  @ApiResponse({ status: 200, description: 'Opening balance set successfully' })
  setOpeningBalance(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      quantityOnHand: number;
      costMinor?: number;
    },
  ) {
    return this.inventoryService.setOpeningBalance(id, tenantId, data);
  }

  // ============================================
  // Inventory Movements
  // ============================================

  @Post('movements/adjustment')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Record an inventory adjustment' })
  @ApiResponse({ status: 201, description: 'Inventory adjustment recorded successfully' })
  recordAdjustment(@Body() data: {
    tenantId: string;
    inventoryProductId: string;
    quantityDelta: number;
    reason: string;
  }) {
    return this.inventoryService.recordAdjustment(data);
  }

  @Post('movements/wastage')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Record inventory wastage' })
  @ApiResponse({ status: 201, description: 'Inventory wastage recorded successfully' })
  recordWastage(@Body() data: {
    tenantId: string;
    inventoryProductId: string;
    quantityWasted: number;
    reason: string;
  }) {
    return this.inventoryService.recordWastage(data);
  }

  @Post('movements/transfer')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Record inventory transfer' })
  @ApiResponse({ status: 201, description: 'Inventory transfer recorded successfully' })
  recordTransfer(@Body() data: {
    tenantId: string;
    inventoryProductId: string;
    quantity: number;
    fromWarehouseId?: string;
    toWarehouseId?: string;
  }) {
    return this.inventoryService.recordTransfer(data);
  }

  @Post('movements')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'inventoryProductId', required: false, type: String })
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiQuery({ name: 'type', required: false, type: String })
  @ApiOperation({ summary: 'List inventory movements' })
  @ApiResponse({ status: 200, description: 'List of inventory movements' })
  listInventoryMovements(
    @Query('tenantId') tenantId: string,
    @Query('inventoryProductId') inventoryProductId?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('type') type?: string,
  ) {
    return this.inventoryService.inventoryMovements(tenantId, {
      inventoryProductId,
      warehouseId,
      type,
    });
  }

  // ============================================
  // Product Ingredients
  // ============================================

  @Put('products/:id/ingredients')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'manager')
  @ApiOperation({ summary: 'Upsert product ingredients' })
  @ApiResponse({ status: 200, description: 'Product ingredients updated successfully' })
  upsertProductIngredients(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      ingredients: Array<{ ingredientId: string; quantity: number }>;
    },
  ) {
    return this.inventoryService.upsertProductIngredients({
      tenantId,
      productId: id,
      ingredients: data.ingredients,
    });
  }

  // ============================================
  // Purchase Orders
  // ============================================

  @Post('purchase-orders')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'purchasing')
  @ApiOperation({ summary: 'Create a purchase order' })
  @ApiResponse({ status: 201, description: 'Purchase order created successfully' })
  createPurchaseOrder(@Body() data: {
    tenantId: string;
    supplierId?: string;
    warehouseId?: string;
    expectedDeliveryDate?: Date;
    note?: string;
    lines: Array<{
      inventoryProductId: string;
      quantity: number;
      unitCostMinor: number;
    }>;
  }) {
    return this.inventoryService.createPurchaseOrder(data);
  }

  @Get('purchase-orders')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'supplierId', required: false, type: String })
  @ApiOperation({ summary: 'List purchase orders' })
  @ApiResponse({ status: 200, description: 'List of purchase orders' })
  listPurchaseOrders(
    @Query('tenantId') tenantId: string,
    @Query('status') status?: string,
    @Query('supplierId') supplierId?: string,
  ) {
    return this.inventoryService.listPurchaseOrders(tenantId, { status, supplierId });
  }

  @Get('purchase-orders/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'Get a purchase order by ID' })
  @ApiResponse({ status: 200, description: 'Purchase order found' })
  getPurchaseOrder(@Param('id') id: string, @Query('tenantId') tenantId?: string) {
    return this.inventoryService.getPurchaseOrder(id, tenantId);
  }

  @Patch('purchase-orders/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'purchasing')
  @ApiOperation({ summary: 'Update a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order updated successfully' })
  updatePurchaseOrder(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      supplierId?: string;
      warehouseId?: string;
      expectedDeliveryDate?: Date;
      note?: string;
      status?: string;
    },
  ) {
    return this.inventoryService.updatePurchaseOrder(id, tenantId, data);
  }

  @Delete('purchase-orders/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Delete a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order deleted successfully' })
  deletePurchaseOrder(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.deletePurchaseOrder(id, tenantId);
  }

  @Patch('purchase-orders/:id/submit')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'purchasing')
  @ApiOperation({ summary: 'Submit a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order submitted successfully' })
  submitPurchaseOrder(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.submitPurchaseOrder(id, tenantId);
  }

  @Patch('purchase-orders/:id/receive')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'warehouse')
  @ApiOperation({ summary: 'Receive goods from a purchase order' })
  @ApiResponse({ status: 200, description: 'Goods received successfully' })
  receivePurchaseOrder(
    @Param('id') id: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      warehouseId: string;
      receivedByLine: Record<string, number>;
    },
  ) {
    return this.inventoryService.receivePurchaseOrder(id, tenantId, data);
  }

  @Patch('purchase-orders/:id/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Cancel a purchase order' })
  @ApiResponse({ status: 200, description: 'Purchase order cancelled successfully' })
  cancelPurchaseOrder(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.cancelPurchaseOrder(id, tenantId);
  }

  // ============================================
  // Stock Receipts
  // ============================================

  @Post('stock-receipts')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'warehouse')
  @ApiOperation({ summary: 'Create a stock receipt' })
  @ApiResponse({ status: 201, description: 'Stock receipt created successfully' })
  createStockReceipt(@Body() data: {
    tenantId: string;
    purchaseOrderId?: string;
    status?: string;
    totalMinor: number;
  }) {
    return this.inventoryService.createStockReceipt(data);
  }

  @Patch('stock-receipts/:id/post')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Post a stock receipt' })
  @ApiResponse({ status: 200, description: 'Stock receipt posted successfully' })
  postStockReceipt(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.postStockReceipt(id, tenantId);
  }

  @Get('stock-receipts')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'tenantId', required: false, type: String })
  @ApiOperation({ summary: 'List stock receipts' })
  @ApiResponse({ status: 200, description: 'List of stock receipts' })
  listStockReceipts(
    @Query('tenantId') tenantId?: string,
    @Query('status') status?: string,
  ) {
    return this.inventoryService.listStockReceipts(tenantId ?? '', { status });
  }

  // ============================================
  // Stock Counts
  // ============================================

  @Post('stock-counts')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'warehouse')
  @ApiOperation({ summary: 'Create a stock count' })
  @ApiResponse({ status: 201, description: 'Stock count created successfully' })
  createStockCount(@Body() data: {
    tenantId: string;
    warehouseId: string;
    locationId?: string;
    note?: string;
  }) {
    return this.inventoryService.createStockCount(data);
  }

  @Get('stock-counts/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiOperation({ summary: 'Get a stock count by ID' })
  @ApiResponse({ status: 200, description: 'Stock count found' })
  getStockCount(@Param('id') id: string, @Query('tenantId') tenantId?: string) {
    return this.inventoryService.getStockCount(id, tenantId);
  }

  @Get('stock-counts')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiOperation({ summary: 'List stock counts' })
  @ApiResponse({ status: 200, description: 'List of stock counts' })
  listStockCounts(
    @Query('tenantId') tenantId: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('status') status?: string,
  ) {
    return this.inventoryService.listStockCounts(tenantId, { warehouseId, status });
  }

  @Patch('stock-counts/:id/set-line')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'warehouse')
  @ApiOperation({ summary: 'Set a stock count line' })
  @ApiResponse({ status: 200, description: 'Stock count line set successfully' })
  setStockCountLine(
    @Param('id') stockCountId: string,
    @Body() data: {
      inventoryProductId: string;
      countedQuantity: number;
      unitCostMinor?: number;
    },
  ) {
    return this.inventoryService.setStockCountLine(stockCountId, data);
  }

  @Patch('stock-counts/:id/complete')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin', 'warehouse')
  @ApiOperation({ summary: 'Complete a stock count' })
  @ApiResponse({ status: 200, description: 'Stock count completed successfully' })
  completeStockCount(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.completeStockCount(id, tenantId);
  }

  @Patch('stock-counts/:id/post')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles('admin')
  @ApiOperation({ summary: 'Post a stock count' })
  @ApiResponse({ status: 200, description: 'Stock count posted successfully' })
  postStockCount(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.inventoryService.postStockCount(id, tenantId);
  }

  // ============================================
  // Reorder Report
  // ============================================

  @Get('reorder-report')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiOperation({ summary: 'Get reorder report' })
  @ApiResponse({ status: 200, description: 'Reorder report retrieved successfully' })
  getReorderReport(@Query('warehouseId') warehouseId?: string) {
    return this.inventoryService.getReorderReport(warehouseId);
  }
}