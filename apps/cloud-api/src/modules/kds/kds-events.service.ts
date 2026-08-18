import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';

/**
 * Fired after a KDS item bump commits, so subscribers can push a fresh
 * board snapshot to connected clients without KdsService knowing anything
 * about WebSockets.
 */
export interface KdsBoardChangedEvent {
  tenantId: string;
  locationId: string;
  stationId: string;
}

/**
 * Fired at most once per order, on the exact bump that makes every one of an
 * order's production tickets (across all stations) ready — the Expo
 * "ProductionOrderReady" moment (FAZA 3 §55-56). Consumed by `KdsGateway` to
 * push a lightweight `order:ready` message to POS clients subscribed to the
 * order's location (not to the KDS station board — a different audience).
 */
export interface KdsOrderReadyEvent {
  tenantId: string;
  locationId: string;
  orderId: string;
  orderNumber: number;
  tableId: string | null;
  tableDisplayName: string | null;
}

const BOARD_CHANGED = 'kds.board.changed';
const ORDER_READY = 'kds.order.ready';

/**
 * Minimal in-process pub/sub that decouples `KdsService` (emits after a
 * committed bump) from `KdsGateway` (broadcasts to subscribed WS clients).
 *
 * Using a small dedicated emitter instead of a direct KdsService -> KdsGateway
 * reference avoids a circular DI dependency between the two providers (the
 * gateway also needs KdsService to build board snapshots). It also avoids
 * pulling in `@nestjs/event-emitter` for a single event type — this codebase
 * has no existing event-bus convention to follow.
 */
@Injectable()
export class KdsEventsService {
  private readonly emitter = new EventEmitter();

  emitBoardChanged(event: KdsBoardChangedEvent): void {
    this.emitter.emit(BOARD_CHANGED, event);
  }

  onBoardChanged(listener: (event: KdsBoardChangedEvent) => void): void {
    this.emitter.on(BOARD_CHANGED, listener);
  }

  emitOrderReady(event: KdsOrderReadyEvent): void {
    this.emitter.emit(ORDER_READY, event);
  }

  onOrderReady(listener: (event: KdsOrderReadyEvent) => void): void {
    this.emitter.on(ORDER_READY, listener);
  }
}
