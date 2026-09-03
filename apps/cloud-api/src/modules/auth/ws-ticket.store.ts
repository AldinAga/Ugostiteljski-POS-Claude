import {
  Inject,
  Injectable,
  OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const WS_TICKET_REDIS = Symbol('WS_TICKET_REDIS');

export interface WsTicketRedisClient {
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

@Injectable()
export class WsTicketStore implements OnModuleDestroy {
  private readonly memory = new Map<string, number>();

  constructor(
    private readonly configService: ConfigService,
    @Optional() @Inject(WS_TICKET_REDIS) private readonly redis?: WsTicketRedisClient | null
  ) {}

  async register(jti: string, ttlSeconds: number): Promise<void> {
    if (this.redis) {
      try {
        await this.redis.set(this.key(jti), '1', 'EX', ttlSeconds);
        return;
      } catch {
        this.assertFallbackAllowed();
      }
    } else {
      this.assertFallbackAllowed();
    }

    this.memory.set(jti, Date.now() + ttlSeconds * 1000);
  }

  async consume(jti: string): Promise<boolean> {
    if (this.redis) {
      try {
        return (await this.redis.getdel(this.key(jti))) !== null;
      } catch {
        this.assertFallbackAllowed();
      }
    } else {
      this.assertFallbackAllowed();
    }

    const expiresAt = this.memory.get(jti);
    this.memory.delete(jti);
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.redis) return;
    try {
      if (this.redis.quit) await this.redis.quit();
      else this.redis.disconnect?.();
    } catch {
      this.redis.disconnect?.();
    }
  }

  private assertFallbackAllowed(): void {
    const appEnv = this.configService.get<string>('appEnv') || process.env.APP_ENV || 'development';
    if (appEnv !== 'development' && appEnv !== 'test') {
      throw new ServiceUnavailableException('WebSocket ticket store unavailable');
    }
  }

  private key(jti: string): string {
    return `ws-ticket:${jti}`;
  }
}

