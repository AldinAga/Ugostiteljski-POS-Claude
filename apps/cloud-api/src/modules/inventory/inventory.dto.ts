import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsNumber,
  Max,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

// ---------------------------------------------------------------------------
// Units of measure
// ---------------------------------------------------------------------------

export class CreateUnitOfMeasureDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  abbreviation!: string;

  @ApiPropertyOptional({ enum: ['weight', 'volume', 'count', 'length', 'other'], default: 'count' })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional({ description: '1 of this unit == conversionFactorToBase of base unit' })
  @IsOptional()
  @IsUUID()
  baseUnitId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  conversionFactorToBase?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isBaseUnit?: boolean;
}

export class UpdateUnitOfMeasureDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  abbreviation?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  conversionFactorToBase?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isBaseUnit?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

// ---------------------------------------------------------------------------
// Warehouses
// ---------------------------------------------------------------------------

export class CreateWarehouseDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiPropertyOptional({
    enum: ['storage', 'kitchen', 'bar', 'kiosk', 'transfer', 'other'],
    default: 'storage',
  })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  address?: Record<string, unknown>;
}

export class UpdateWarehouseDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  address?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

export class CreateSupplierDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  contactName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  contactEmail?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  contactPhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  address?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  taxId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  paymentTerms?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  leadTimeDays?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isPreferred?: boolean;
}

export class UpdateSupplierDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  contactName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  contactEmail?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  contactPhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  address?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  taxId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  paymentTerms?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  leadTimeDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPreferred?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

// ---------------------------------------------------------------------------
// Inventory products
// ---------------------------------------------------------------------------

export class CreateInventoryProductDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiPropertyOptional({ description: 'Optional link to a sold catalog product' })
  @IsOptional()
  @IsUUID()
  productId?: string;

  @ApiProperty()
  @IsUUID()
  unitOfMeasureId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sku?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  barcode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  purchasePriceMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  defaultCostMinor?: number;

  @ApiPropertyOptional({ description: 'Minimum quantity before reorder is triggered' })
  @IsOptional()
  @IsNumber()
  reorderLevel?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  reorderQuantity?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isPerishable?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isTracked?: boolean;
}

export class UpdateInventoryProductDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  productId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  unitOfMeasureId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  barcode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  purchasePriceMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  defaultCostMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  reorderLevel?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  reorderQuantity?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPerishable?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isTracked?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class SetOpeningBalanceDto {
  @ApiProperty()
  @IsUUID()
  warehouseId!: string;

  @ApiProperty({ description: 'Quantity in base unit (positive)' })
  @IsNumber()
  @Min(1)
  quantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  unitCostMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

// ---------------------------------------------------------------------------
// Inventory movements (adjustment / transfer / wastage)
// ---------------------------------------------------------------------------

export class RecordAdjustmentDto {
  @ApiProperty()
  @IsUUID()
  inventoryProductId!: string;

  @ApiProperty()
  @IsUUID()
  warehouseId!: string;

  @ApiProperty({
    description: 'Signed quantity: positive = adjustment_in, negative = adjustment_out',
  })
  @IsNumber()
  quantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  unitCostMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  batchRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

export class RecordWastageDto {
  @ApiProperty()
  @IsUUID()
  inventoryProductId!: string;

  @ApiProperty()
  @IsUUID()
  warehouseId!: string;

  @ApiProperty({ description: 'Wasted quantity (positive, always outbound)' })
  @IsNumber()
  @Min(1)
  quantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  unitCostMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}

export class RecordTransferDto {
  @ApiProperty()
  @IsUUID()
  inventoryProductId!: string;

  @ApiProperty()
  @IsUUID()
  fromWarehouseId!: string;

  @ApiProperty()
  @IsUUID()
  toWarehouseId!: string;

  @ApiProperty({ description: 'Quantity moved (positive)' })
  @IsNumber()
  @Min(1)
  quantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

export class PurchaseOrderLineDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  inventoryProductId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty()
  @IsNumber()
  @Min(1)
  quantity!: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  unitCostMinor!: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  taxRateBps?: number;
}

export class CreatePurchaseOrderDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  warehouseId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  externalRef?: string;

  @ApiPropertyOptional({ default: 'RSD' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  shippingMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  expectedDeliveryDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  orderedByEmployeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiProperty({ type: [PurchaseOrderLineDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderLineDto)
  lines!: PurchaseOrderLineDto[];
}

// Generic draft edit. `status` is deliberately absent: status moves only through
// the submit / receive / cancel transitions, and main.ts's global pipe
// (forbidNonWhitelisted) turns a body carrying it, or `tenantId`, into a 400.
export class UpdatePurchaseOrderDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  warehouseId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  expectedDeliveryDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

export class SubmitPurchaseOrderDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  expectedDeliveryDate?: string;
}

export class ReceivePurchaseOrderDto {
  @ApiProperty()
  @IsUUID()
  warehouseId!: string;

  @ApiProperty({ description: 'Received quantities keyed by purchase order line id' })
  @IsObject()
  receivedByLine!: Record<string, number>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

// ---------------------------------------------------------------------------
// Stock receipts
// ---------------------------------------------------------------------------

export class StockReceiptLineDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  inventoryProductId?: string;

  @ApiPropertyOptional({ description: 'Links back to the originating PO line' })
  @IsOptional()
  @IsUUID()
  purchaseOrderLineId?: string;

  @ApiProperty()
  @IsNumber()
  @Min(1)
  quantity!: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  unitCostMinor!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  batchRef?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  expiryDate?: string;
}

export class CreateStockReceiptDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  purchaseOrderId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @ApiProperty()
  @IsUUID()
  warehouseId!: string;

  @ApiPropertyOptional({ default: 'RSD' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  receivedByEmployeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiProperty({ type: [StockReceiptLineDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockReceiptLineDto)
  lines!: StockReceiptLineDto[];
}

// ---------------------------------------------------------------------------
// Stock counts
// ---------------------------------------------------------------------------

export class CreateStockCountDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiProperty()
  @IsUUID()
  warehouseId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  countedByEmployeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

export class SetStockCountLineDto {
  @ApiProperty()
  @IsUUID()
  inventoryProductId!: string;

  // The book quantity is deliberately absent: the server reads it from the stock levels, and
  // the global ValidationPipe (forbidNonWhitelisted) rejects a body that still sends one.
  @ApiProperty({ description: 'Physically counted quantity' })
  @IsNumber()
  @Min(0)
  @Max(999999999999) // inside numeric(20,6); a larger value would be a 500, not a 400
  countedQuantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

// ---------------------------------------------------------------------------
// Product ingredients (recipes / BOM)
// ---------------------------------------------------------------------------

export class ProductIngredientDto {
  @ApiProperty()
  @IsUUID()
  inventoryProductId!: string;

  @ApiProperty({ description: 'Quantity of inventory consumed per unit of the sold product' })
  @IsNumber()
  quantityPerUnit!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  unitOfMeasureId?: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isWasteable?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  displayOrder?: number;
}

export class UpsertProductIngredientsDto {
  // tenantId is set by the controller from authenticated context (request.tenantId),
  // NOT accepted from the request body — see the class comment on
  // InventoryController. Dropped from the DTO rather than kept-and-ignored so
  // that main.ts's global ValidationPipe (whitelist + forbidNonWhitelisted)
  // turns a body that still carries `tenantId` into a hard 400 instead of a
  // silently discarded field. Same treatment as CreateOrderDto.
  // @ApiProperty()
  // @IsUUID()
  // tenantId!: string;

  @ApiProperty()
  @IsUUID()
  productId!: string;

  @ApiProperty({ type: [ProductIngredientDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductIngredientDto)
  ingredients!: ProductIngredientDto[];
}

// Wire shape of PUT /inventory/products/:id/ingredients: the product id is in the path and the
// tenant comes from the request, so the body is just the list. UpsertProductIngredientsDto above
// describes a different (unused) shape, which is why it is not reused here.
export class ProductIngredientLineDto {
  @ApiProperty()
  @IsUUID()
  ingredientId!: string;

  @ApiProperty()
  @IsNumber()
  quantity!: number;
}

export class UpsertProductIngredientsBodyDto {
  @ApiProperty({ type: [ProductIngredientLineDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductIngredientLineDto)
  ingredients!: ProductIngredientLineDto[];
}
