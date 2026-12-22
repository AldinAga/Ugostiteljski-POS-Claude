/**
 * Which routes may answer while the licence is EXPIRED. The marker is opt-in per route, so this
 * pins the exact set: adding a route to it (or putting it on a write) must be a conscious change
 * to this list, not a side effect.
 */
import { RequestMethod } from '@nestjs/common';
import { KdsController } from '../../modules/kds/kds.controller';
import { OrderController } from '../../modules/orders/order.controller';
import { ALLOW_LAPSED_LICENCE_KEY } from './lapsed-licence.decorator';

function marked(controller: { prototype: object }): Array<{ name: string; method: number }> {
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
    .filter((n) => Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, proto[n] as object) === true)
    .map((n) => ({ name: n, method: Reflect.getMetadata('method', proto[n] as object) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe('@AllowLapsedLicence: the routes that stay readable after the licence expires', () => {
  it('KDS: only the four read routes (stations, board, expo, items)', () => {
    const routes = marked(KdsController);
    expect(routes.map((r) => r.name)).toHaveLength(4);
    expect(routes.every((r) => r.method === RequestMethod.GET)).toBe(true);
  });

  it('orders: only GET list, GET :id and GET :id/item-balances', () => {
    const routes = marked(OrderController);
    expect(routes.map((r) => r.name)).toHaveLength(3);
    expect(routes.every((r) => r.method === RequestMethod.GET)).toBe(true);
  });

  it('is never set on a class, which would open every route of the controller', () => {
    expect(Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, KdsController)).toBeUndefined();
    expect(Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, OrderController)).toBeUndefined();
  });
});
