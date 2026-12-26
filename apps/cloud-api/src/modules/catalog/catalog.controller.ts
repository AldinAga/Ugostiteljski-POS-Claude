import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Put,
  Patch,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AllowApiKey, RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { AllowBlockedLicence } from '../../common/guards/blocked-licence.decorator';
import { GuestAllowed } from '../../common/guards/guest-allowed.decorator';
import { CatalogService } from './catalog.service';
import { tenantOf } from '../../common/tenant/tenant-of';
import {
  AddVariantDto,
  CreateCategoryDto,
  CreateModifierGroupDto,
  CreateProductDto,
  CreateTaxProfileDto,
  ModifierDto,
  UpdateCategoryDto,
  UpdateModifierDto,
  UpdateModifierGroupDto,
  UpdateProductDto,
  UpsertPriceListDto,
} from './catalog.dto';
import { ObjectStorageService } from '../storage/object-storage.service';

// Menu/category photos only — generous but bounded (8 MB), image-only. Same reasoning
// as TenantController's branding-logo upload (apps/cloud-api/src/modules/tenant/tenant.controller.ts).
const MAX_IMAGE_SIZE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function assertImageFile(file?: {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
}): asserts file is { buffer: Buffer; mimetype: string; originalname: string } {
  if (!file) {
    throw new BadRequestException('No file uploaded (expected multipart field "file")');
  }
  if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
    throw new BadRequestException(
      `Unsupported content type "${file.mimetype}". Allowed: ${[...ALLOWED_IMAGE_MIME_TYPES].join(', ')}`
    );
  }
}

@ApiTags('catalog')
@Controller('catalog')
@RequireModule('catalog')
@AllowApiKey() // menu, categories, products, modifiers, price lists; tax profiles opt out below
export class CatalogController {
  constructor(
    private readonly catalogService: CatalogService,
    private readonly objectStorage: ObjectStorageService
  ) {}

  @RejectApiKey() // tax rates are a fiscal setting; only a person changes them
  @Post('tax-profiles')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Create a tax profile for the authenticated tenant' })
  @ApiResponse({ status: 201, description: 'Tax profile created successfully' })
  async createTaxProfile(@Req() request: any, @Body() data: CreateTaxProfileDto) {
    return this.catalogService.createTaxProfile(data, tenantOf(request));
  }

  @Get('tax-profiles')
  @AllowLapsedLicence()
  @RequirePermission('catalog.view')
  @ApiOperation({ summary: 'List tax profiles for the authenticated tenant' })
  @ApiQuery({ name: 'activeOnly', required: false, enum: ['true', 'false'], example: 'true' })
  @ApiResponse({ status: 200, description: 'List of tax profiles' })
  async listTaxProfiles(@Req() request: any, @Query('activeOnly') activeOnly?: string) {
    return this.catalogService.listTaxProfiles(tenantOf(request), activeOnly !== 'false');
  }

  @Post('categories')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Create a category for the authenticated tenant' })
  @ApiResponse({ status: 201, description: 'Category created successfully' })
  async createCategory(@Req() request: any, @Body() data: CreateCategoryDto) {
    return this.catalogService.createCategory(data, tenantOf(request));
  }

  @Get('categories')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('catalog.view')
  // The QR menu (guest-web catalog store) renders from this list.
  @GuestAllowed()
  @ApiOperation({ summary: 'List categories for the authenticated tenant' })
  @ApiQuery({ name: 'activeOnly', required: false, enum: ['true', 'false'], example: 'true' })
  @ApiResponse({ status: 200, description: 'List of categories' })
  async listCategories(@Req() request: any, @Query('activeOnly') activeOnly?: string) {
    return this.catalogService.listCategories(tenantOf(request), activeOnly !== 'false');
  }

  @Patch('categories/:id')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Update a category' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Category updated successfully' })
  async updateCategory(
    @Param('id') id: string,
    @Body() data: UpdateCategoryDto,
    @Req() request: any
  ) {
    return this.catalogService.updateCategory(
      id,
      data as Record<string, unknown>,
      tenantOf(request)
    );
  }

  @Post('categories/:id/image')
  @RequirePermission('catalog.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMAGE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } },
  })
  @ApiOperation({ summary: 'Upload a category photo' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Category updated with the new image URL' })
  async uploadCategoryImage(
    @Param('id') id: string,
    @Req() request: any,
    @UploadedFile() file?: { buffer: Buffer; mimetype: string; originalname: string }
  ) {
    assertImageFile(file);
    const tenantId = tenantOf(request);
    const extension = file.originalname.includes('.')
      ? file.originalname.slice(file.originalname.lastIndexOf('.'))
      : '';
    const key = `tenants/${tenantId}/catalog/categories/${id}-${Date.now()}${extension}`;
    const uploaded = await this.objectStorage.uploadObject(key, file.buffer, file.mimetype);
    return this.catalogService.setCategoryImage(id, uploaded.url, tenantId);
  }

  @Post('categories/:id/deactivate')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Deactivate a category (soft delete)' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Category deactivated' })
  async deactivateCategory(@Param('id') id: string, @Req() request: any) {
    return this.catalogService.deactivateCategory(id, tenantOf(request));
  }

  @Delete('categories/:id')
  @RequirePermission('catalog.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Permanently delete a category (its products lose the category assignment, not deleted)',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 204, description: 'Category deleted' })
  async deleteCategory(@Param('id') id: string, @Req() request: any) {
    await this.catalogService.deleteCategory(id, tenantOf(request));
  }

  @Post('products')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Create a product for the authenticated tenant' })
  @ApiResponse({ status: 201, description: 'Product created successfully' })
  async createProduct(@Req() request: any, @Body() data: CreateProductDto) {
    return this.catalogService.createProduct(data, tenantOf(request));
  }

  @Get('products')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('catalog.view')
  // The QR menu (guest-web catalog store) renders from this list.
  @GuestAllowed()
  @ApiOperation({ summary: 'List products for the authenticated tenant (paginated)' })
  @ApiQuery({ name: 'categoryId', required: false })
  @ApiQuery({ name: 'activeOnly', required: false, enum: ['true', 'false'], example: 'true' })
  @ApiQuery({ name: 'page', required: false, example: '1' })
  @ApiQuery({ name: 'limit', required: false, example: '20' })
  @ApiResponse({
    status: 200,
    description:
      'Paginated list of products. Each carries modifierGroups (active groups and modifiers only, the POS picker view) and, for staff callers, assignedModifierGroupIds (every linked group id incl. inactive/empty ones, for the admin form).',
  })
  async listProducts(
    @Req() request: any,
    @Query('categoryId') categoryId?: string,
    @Query('activeOnly') activeOnly?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string
  ) {
    const tenantId = tenantOf(request);
    const currentPage = Math.max(Number(page ?? '1'), 1);
    const perPage = Math.min(Math.max(Number(limit ?? '20'), 1), 500);
    const offset = (currentPage - 1) * perPage;

    const [data, total] = await Promise.all([
      this.catalogService.listProducts({
        tenantId,
        categoryId,
        activeOnly: activeOnly !== 'false',
        limit: perPage,
        offset,
      }),
      this.catalogService.countProducts({
        tenantId,
        categoryId,
        activeOnly: activeOnly !== 'false',
      }),
    ]);

    // The POS renders its modifier picker from this list (and caches it for offline use), so the
    // groups travel with the page instead of costing one product-detail request per tap.
    const withGroups = await this.catalogService.attachModifierGroups(tenantId, data);
    // The admin form needs every assigned group id, even those the picker hides. A QR guest
    // (request.guestTableId, see GuestTokenGuard) must keep seeing exactly what it saw before,
    // so the field is dropped for them rather than leaking hidden configuration.
    const out = request.guestTableId
      ? withGroups.map(({ assignedModifierGroupIds: _hidden, ...product }) => product)
      : withGroups;
    return { data: out, meta: { page: currentPage, limit: perPage, total } };
  }

  @Get('products/:id')
  @AllowLapsedLicence()
  @RequirePermission('catalog.view')
  @ApiOperation({ summary: 'Get product with variants and modifier groups' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Product details' })
  @ApiResponse({
    status: 404,
    description: 'Product not found (or does not belong to caller tenant)',
  })
  async getProduct(@Param('id') id: string, @Req() request: any) {
    return this.catalogService.getProductByTenant(id, request.tenantId);
  }

  @Put('products/:id')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Update product' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Product updated successfully' })
  async updateProduct(
    @Param('id') id: string,
    @Body() data: UpdateProductDto,
    @Req() request: any
  ) {
    return this.catalogService.updateProduct(id, data, request.tenantId);
  }

  @Post('products/:id/image')
  @RequirePermission('catalog.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMAGE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } },
  })
  @ApiOperation({ summary: 'Upload a product (jelo/pice) photo' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Product updated with the new image URL' })
  async uploadProductImage(
    @Param('id') id: string,
    @Req() request: any,
    @UploadedFile() file?: { buffer: Buffer; mimetype: string; originalname: string }
  ) {
    assertImageFile(file);
    const tenantId = tenantOf(request);
    const extension = file.originalname.includes('.')
      ? file.originalname.slice(file.originalname.lastIndexOf('.'))
      : '';
    const key = `tenants/${tenantId}/catalog/products/${id}-${Date.now()}${extension}`;
    const uploaded = await this.objectStorage.uploadObject(key, file.buffer, file.mimetype);
    return this.catalogService.setProductImage(id, uploaded.url, tenantId);
  }

  @Delete('products/:id')
  @RequirePermission('catalog.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Permanently delete a product (use PUT .../:id { isActive: false } to only hide it)',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 204, description: 'Product deleted' })
  async deleteProduct(@Param('id') id: string, @Req() request: any) {
    await this.catalogService.deleteProduct(id, tenantOf(request));
  }

  @Post('products/:id/variants')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Add a product variant' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 201, description: 'Variant created successfully' })
  async addVariant(@Param('id') id: string, @Body() data: AddVariantDto, @Req() request: any) {
    return this.catalogService.addVariant(id, data, request.tenantId);
  }

  @Post('modifier-groups')
  @RequirePermission('catalog.manage')
  @ApiOperation({
    summary: 'Create a modifier group with optional modifiers, for the authenticated tenant',
  })
  @ApiResponse({ status: 201, description: 'Modifier group created successfully' })
  async createModifierGroup(@Req() request: any, @Body() data: CreateModifierGroupDto) {
    return this.catalogService.createModifierGroup(data, tenantOf(request));
  }

  @Get('modifier-groups')
  @AllowLapsedLicence()
  @RequirePermission('catalog.view')
  @ApiOperation({ summary: 'List all modifier groups (with modifiers) of the tenant' })
  @ApiResponse({ status: 200, description: 'Modifier groups with their modifiers' })
  async listModifierGroups(@Req() request: any) {
    return this.catalogService.listModifierGroups(tenantOf(request));
  }

  @Patch('modifier-groups/:id')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Update a modifier group' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Modifier group updated' })
  async updateModifierGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdateModifierGroupDto,
    @Req() request: any
  ) {
    return this.catalogService.updateModifierGroup(id, data, tenantOf(request));
  }

  @Delete('modifier-groups/:id')
  @RequirePermission('catalog.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a modifier group (past orders keep their own snapshot)' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 204, description: 'Modifier group deleted' })
  async deleteModifierGroup(@Param('id', ParseUUIDPipe) id: string, @Req() request: any) {
    await this.catalogService.deleteModifierGroup(id, tenantOf(request));
  }

  @Post('modifier-groups/:id/modifiers')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Add a modifier to an existing group' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 201, description: 'Modifier created' })
  async addModifier(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: ModifierDto,
    @Req() request: any
  ) {
    return this.catalogService.addModifier(id, data, tenantOf(request));
  }

  @Patch('modifiers/:id')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Update a modifier' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Modifier updated' })
  async updateModifier(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdateModifierDto,
    @Req() request: any
  ) {
    return this.catalogService.updateModifier(id, data, tenantOf(request));
  }

  @Delete('modifiers/:id')
  @RequirePermission('catalog.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a modifier (past orders keep their own snapshot)' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 204, description: 'Modifier deleted' })
  async deleteModifier(@Param('id', ParseUUIDPipe) id: string, @Req() request: any) {
    await this.catalogService.deleteModifier(id, tenantOf(request));
  }

  @Delete('products/:id/modifier-groups/:groupId')
  @RequirePermission('catalog.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Unassign a modifier group from a product (idempotent)' })
  @ApiParam({ name: 'id' })
  @ApiParam({ name: 'groupId' })
  @ApiResponse({ status: 204, description: 'Modifier group unassigned' })
  async unassignModifierGroup(
    @Param('id', ParseUUIDPipe) productId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Req() request: any
  ) {
    await this.catalogService.unassignModifierGroup(productId, groupId, tenantOf(request));
  }

  @Post('products/:id/modifier-groups/:groupId')
  @RequirePermission('catalog.manage')
  @ApiOperation({ summary: 'Assign a modifier group to a product' })
  @ApiParam({ name: 'id' })
  @ApiParam({ name: 'groupId' })
  @ApiQuery({ name: 'displayOrder', required: false, example: '0' })
  @ApiResponse({ status: 200, description: 'Modifier group assigned' })
  async assignModifierGroup(
    @Param('id') productId: string,
    @Param('groupId') groupId: string,
    @Req() request: any,
    @Query('displayOrder') displayOrder?: string
  ) {
    const parsed = Number(displayOrder ?? '0');
    return this.catalogService.assignModifierGroup(
      productId,
      groupId,
      Number.isFinite(parsed) ? parsed : 0,
      request.tenantId
    );
  }

  @Post('price-lists')
  @RequirePermission('catalog.manage')
  @ApiOperation({
    summary: 'Create or update a price list with items, for the authenticated tenant',
  })
  @ApiResponse({ status: 201, description: 'Price list created/updated successfully' })
  async upsertPriceList(@Req() request: any, @Body() data: UpsertPriceListDto) {
    return this.catalogService.upsertPriceList(data, tenantOf(request));
  }
}
