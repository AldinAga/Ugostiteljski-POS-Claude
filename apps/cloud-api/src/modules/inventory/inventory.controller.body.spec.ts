import { BadRequestException } from '@nestjs/common';
import { InventoryController } from './inventory.controller';

// Express 5 leaves req.body undefined for a request without a body. This handler's body is an inline
// type, so no ValidationPipe stands in front of it; the controller itself has to answer 400.
describe('InventoryController.upsertProductIngredients without a usable body', () => {
  const service = { upsertProductIngredients: jest.fn().mockResolvedValue({ ok: true }) };
  const controller = new InventoryController(service as any);
  const request = { tenantId: 'tenant-1' };

  beforeEach(() => service.upsertProductIngredients.mockClear());

  it.each([
    ['undefined body', undefined],
    ['empty object', {}],
    ['ingredients not an array', { ingredients: 'x' }],
  ])('rejects %s with 400 and never calls the service', (_label, body) => {
    expect(() => controller.upsertProductIngredients('p1', body as any, request)).toThrow(
      BadRequestException
    );
    expect(service.upsertProductIngredients).not.toHaveBeenCalled();
  });

  it('passes a valid list through, scoped to the request tenant', async () => {
    const ingredients = [{ ingredientId: 'i1', quantity: 2 }];
    await controller.upsertProductIngredients('p1', { ingredients }, request);
    expect(service.upsertProductIngredients).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      productId: 'p1',
      ingredients,
    });
  });
});
