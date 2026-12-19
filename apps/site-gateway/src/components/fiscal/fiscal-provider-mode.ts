import type { Logger } from '../../core/logger.js';
import { inFlightWork } from '../../core/in-flight.js';
import { parseProviderMode, type FiscalLocationState } from './fiscal-location-state.js';

/**
 * Pulls from the cloud whether this gateway is a demo or a live one, so a demo gateway can be kept
 * away from a real fiscal provider (see FiscalLocationState and
 * FiscalizationService.resolveProvider).
 *
 * The cloud answers `GET /fiscal/storno-approval-threshold/provider-mode` (same controller as the
 * threshold routes, device credential auth, tenant and location read from the device row there):
 * `{ locationId: string|null, isDemo: boolean, fiscalProvider: 'live'|'mock' }`, with
 * `Cache-Control: no-store`. Only a 200 is a decision. A tenant or location the cloud cannot find
 * is also a 200, as demo/mock. The `locationId` in the answer is not used for any decision.
 *
 * What it guards:
 *   - 401, 429, 5xx (a transient database error is a 503), a network error, a timeout or an
 *     unreadable body all mean "I do not know". They change nothing: a confirmed live gateway
 *     keeps its last live answer until the TTL, a demo gateway stays demo, and an unconfirmed one
 *     stays unconfirmed. Nothing here ever invents "live" and a cloud blip never invents "mock".
 *   - The next tick asks again.
 */

export interface ProviderModeClient {
  /** True when the cloud says demo. Throws when the call does not end in a readable decision. */
  read(): Promise<boolean>;
}

export interface HttpProviderModeClientOptions {
  /** Cloud API base including the `/api/v1` prefix (`config.cloudApiBaseUrl`). */
  baseUrl: string;
  deviceId: string;
  deviceCredential: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const PATH = '/fiscal/storno-approval-threshold/provider-mode';

export class HttpProviderModeClient implements ProviderModeClient {
  constructor(private readonly options: HttpProviderModeClientOptions) {}

  async read(): Promise<boolean> {
    const { baseUrl, deviceId, deviceCredential } = this.options;
    const res = await (this.options.fetchImpl ?? fetch)(`${baseUrl.replace(/\/$/, '')}${PATH}`, {
      method: 'GET',
      headers: { 'x-device-id': deviceId, 'x-device-credential': deviceCredential },
      cache: 'no-store',
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    // Anything but a plain 200 is "I do not know" (a 204 or a redirect carries no decision).
    if (res.status !== 200) throw new Error(`Cloud GET ${PATH} answered ${res.status}`);
    return parseProviderMode(await res.json().catch(() => null));
  }
}

export interface ProviderModePullerDeps {
  client: ProviderModeClient;
  state: FiscalLocationState;
  logger: Logger;
  intervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 60_000;

export class ProviderModePuller {
  private readonly client: ProviderModeClient;
  private readonly state: FiscalLocationState;
  private readonly logger: Logger;
  private readonly intervalMs: number;
  private running = false;
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;
  private lastLogged: boolean | null = null;

  constructor(deps: ProviderModePullerDeps) {
    this.client = deps.client;
    this.state = deps.state;
    this.logger = deps.logger;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** Pulls right after the start, then every interval. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info({ intervalMs: this.intervalMs }, 'Fiscal provider-mode puller started');
    this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void inFlightWork
        .track('fiscal-provider-mode-puller', this.tick())
        .catch((error) => {
          this.logger.error({ err: error }, 'Fiscal provider-mode puller tick threw unexpectedly');
        })
        .finally(() => this.schedule(this.intervalMs));
    }, delayMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.logger.info('Fiscal provider-mode puller stopped');
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let isDemo: boolean;
      try {
        isDemo = await this.client.read();
      } catch (error) {
        // The stored answer stays: live keeps counting until its TTL, nothing is invented.
        this.logger.warn(
          { err: error },
          'Fiscal provider-mode puller could not read a decision from the cloud; keeping the last answer'
        );
        return;
      }
      this.state.record(isDemo);
      if (this.lastLogged !== isDemo) {
        this.lastLogged = isDemo;
        this.logger.warn(
          { audit: 'fiscal_provider_mode', isDemo },
          isDemo
            ? 'The cloud says this gateway is a demo: the real fiscal provider is blocked'
            : 'The cloud confirmed this gateway as live'
        );
      }
    } finally {
      this.ticking = false;
    }
  }
}
