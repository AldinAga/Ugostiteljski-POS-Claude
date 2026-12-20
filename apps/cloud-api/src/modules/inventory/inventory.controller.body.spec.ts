import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { UpsertProductIngredientsBodyDto } from './inventory.dto';

// PUT /inventory/products/:id/ingredients used to take an inline body type, which ValidationPipe
// cannot check, so a request without a usable body reached the service. It now has a DTO; this runs
// the same pipe options as main.ts against it.
describe('UpsertProductIngredientsBodyDto through the global ValidationPipe', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const run = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: UpsertProductIngredientsBodyDto });
  const id = 'a0000000-0000-4000-8000-000000000004';

  it.each([
    ['empty object (what defaultRequestBody gives a request without a body)', {}],
    ['ingredients not an array', { ingredients: 'x' }],
    ['a line without an ingredientId', { ingredients: [{ quantity: 2 }] }],
    [
      'a line whose ingredientId is not a uuid',
      { ingredients: [{ ingredientId: 'x', quantity: 2 }] },
    ],
    [
      'a line whose quantity is not a number',
      { ingredients: [{ ingredientId: id, quantity: 'abc' }] },
    ],
    ['an unknown field', { ingredients: [], tenantId: 'other' }],
  ])('rejects %s with 400', async (_label, body) => {
    await expect(run(body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a valid list', async () => {
    const body = { ingredients: [{ ingredientId: id, quantity: 2 }] };
    await expect(run(body)).resolves.toMatchObject(body);
  });
});
