import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { AddOrderItemDto } from './order.dto';
import { OrderController } from './order.controller';

/**
 * A client-generated item id makes add-item safe to retry (the service already dedupes on it, see
 * OrderService.addItem). The global ValidationPipe is `whitelist + forbidNonWhitelisted` (main.ts),
 * so an `id` the DTO does not declare is a 400 before the service ever sees it: the guest app could
 * not use the dedupe at all. These pin that the DTO accepts the id, validates its shape, and that
 * the controller hands it on.
 */
describe('add-item with a client item id', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const meta = { type: 'body' as const, metatype: AddOrderItemDto };
  const body = { productName: 'Pivo', quantity: 1, unitPriceMinor: 300 };
  const ID = '3f0a7a3e-7b0c-4d2c-9a53-0c1e3a9d4b11';

  it('accepts a UUID id and keeps it', async () => {
    const out = (await pipe.transform({ ...body, id: ID }, meta)) as AddOrderItemDto;
    expect((out as { id?: string }).id).toBe(ID);
  });

  it('still accepts a body without an id (pos-web)', async () => {
    const out = (await pipe.transform(body, meta)) as AddOrderItemDto;
    expect((out as { id?: string }).id).toBeUndefined();
  });

  it('rejects an id that is not a UUID', async () => {
    await expect(pipe.transform({ ...body, id: 'not-a-uuid' }, meta)).rejects.toBeInstanceOf(
      BadRequestException
    );
  });

  it('the controller passes the id on to the service', async () => {
    const service = { addItem: jest.fn().mockResolvedValue({ id: 'o-1' }) };
    const rbac = { canAccess: jest.fn().mockResolvedValue(false) };
    const controller = new OrderController(service as any, rbac as any);
    await controller.addItem('o-1', { ...body, id: ID } as any, {
      tenantId: 't',
      employeeId: 'qr-guest',
      guestTableId: 'table-7',
    });
    expect(service.addItem.mock.calls[0][1]).toMatchObject({ id: ID });
  });
});
