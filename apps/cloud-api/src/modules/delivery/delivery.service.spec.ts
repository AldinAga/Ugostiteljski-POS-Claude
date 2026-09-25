import { DeliveryService } from './delivery.service';

// Pins the one pricing decision DeliveryService makes: a Wolt/Glovo order keeps the PLATFORM's
// price (priceSource 'caller'), because that is what the customer already paid. Every other
// add-item path re-prices from the catalog — if this call were switched to 'catalog', a Wolt
// order's kitchen ticket and receipt would silently disagree with the platform's payout.

function chain(rows: any[]) {
  const promise = Promise.resolve(rows);
  const c: any = {
    from: jest.fn(() => c),
    where: jest.fn(() => c),
    limit: jest.fn(() => c),
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
  };
  return c;
}

describe('DeliveryService.handleWebhook — pricing', () => {
  it("adds platform items with priceSource 'caller' at the platform's unit price", async () => {
    const selects = [
      [{ tenantId: 't1', locationId: 'loc-1', webhookSecretEncrypted: 'enc' }], // venue config
      [], // no existing order for this external ref
      [{ id: 'p-1', sku: 'PIZZA', tenantId: 't1' }], // catalog match by SKU
    ];
    const db: any = { select: jest.fn(() => chain(selects.shift() ?? [])) };
    const orderService: any = {
      create: jest.fn().mockResolvedValue({ id: 'order-1' }),
      addItem: jest.fn().mockResolvedValue({ id: 'order-1', items: [] }),
      sendItemsToKitchen: jest.fn().mockResolvedValue(undefined),
    };
    const wolt: any = {
      parseOrder: jest.fn(() => ({
        externalVenueId: 'venue-1',
        externalOrderId: 'wolt-42',
        customerNote: undefined,
        items: [
          { externalProductId: 'PIZZA', name: 'Pizza (Wolt)', quantity: 1, unitPriceMinor: 990 },
        ],
      })),
      verifyWebhook: jest.fn(() => true),
    };
    const service = new DeliveryService(
      db,
      orderService,
      wolt,
      {} as any,
      {
        decrypt: jest.fn(() => 'secret'),
      } as any
    );

    await service.handleWebhook('wolt', {}, Buffer.from('{}'));

    expect(orderService.addItem).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({ productId: 'p-1', unitPriceMinor: 990 }),
      { tenantId: 't1', priceSource: 'caller' }
    );
  });
});
