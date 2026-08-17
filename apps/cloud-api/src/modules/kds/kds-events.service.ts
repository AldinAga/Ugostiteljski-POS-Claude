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

const BOARD_CHANGED = 'kds.board.changed';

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
}
