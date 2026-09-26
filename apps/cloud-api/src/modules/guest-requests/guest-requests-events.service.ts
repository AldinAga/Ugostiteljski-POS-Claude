import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';
import type { GuestRequestEvent } from './guest-requests.types';

const CREATED = 'guest-request.created';
const ACKNOWLEDGED = 'guest-request.acknowledged';

/**
 * Same decoupling as KdsEventsService: the service emits after its write has
 * committed and KdsGateway (which owns the /ws/kds sockets) listens. That keeps
 * GuestRequestsModule free of any dependency on KdsModule, so KdsModule can
 * import this one without a cycle.
 */
@Injectable()
export class GuestRequestsEventsService {
  private readonly emitter = new EventEmitter();

  emitCreated(event: GuestRequestEvent): void {
    this.emitter.emit(CREATED, event);
  }

  onCreated(listener: (event: GuestRequestEvent) => void): void {
    this.emitter.on(CREATED, listener);
  }

  emitAcknowledged(event: GuestRequestEvent): void {
    this.emitter.emit(ACKNOWLEDGED, event);
  }

  onAcknowledged(listener: (event: GuestRequestEvent) => void): void {
    this.emitter.on(ACKNOWLEDGED, listener);
  }
}
