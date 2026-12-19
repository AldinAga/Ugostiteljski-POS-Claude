import type { Logger } from '../../core/logger.js';
import { inFlightWork } from '../../core/in-flight.js';
import {
  parseFiscalLocations,
  type FiscalLocationEntry,
  type FiscalLocationState,
} from './fiscal-location-state.js';

/**
 * Pulls from the cloud whether this gateway's location is a demo or a live one, so a demo location
 * can be kept away from a real fiscal provider (see FiscalLocationState and
 * FiscalizationService.resolveProvider).
 *
 * The cloud answers `GET /fiscal/storno-approval-threshold/provider-mode` (same controller as the
 * threshold routes, device credential auth, tenant and location read from the device row there):
 * `{ locationId: string|null, isDemo: boolean, fiscalProvider: 'live'|'mock' }`.
 *
 * What it guards:
 *   - A failed or unreadable call changes nothing. A confirmed live location keeps its last live
 *     answer until the TTL runs out; a transient cloud error never turns a real restaurant into a
 *     mock one, and never promotes a demo one to live.
 *   - Only a well-formed answer is stored. A `locationId` of null (the cloud knows no location for
 *     this device) stores nothing, which leaves every location unconfirmed.
 */

export interface ProviderModeClient {
  /** Throws when the call does not end in a readable answer. */
  read(): Promise<FiscalLocationEntry | null>;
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

  async read(): Promise<FiscalLocationEntry | null> {
    const { baseUrl, deviceId, deviceCredential } = this.options;
    const res = await (this.options.fetchImpl ?? fetch)(`${baseUrl.replace(/\/$/, '')}${PATH}`, {
      method: 'GET',
      headers: { 'x-device-id': deviceId, 'x-device-credential': deviceCredential },
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`Cloud GET ${PATH} answered ${res.status}`);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') throw new Error(`Cloud GET ${PATH}: unreadable body`);
    if (body.locationId === null) return null;
    // parseFiscalLocations drops anything malformed and reads a self-contradicting answer as demo.
    const [entry] = parseFiscalLocations([body]);
    if (!entry) throw new Error(`Cloud GET ${PATH}: invalid answer`);
    return entry;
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
  private lastLogged: string | null = null;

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
      let entry: FiscalLocationEntry | null;
      try {
        entry = await this.client.read();
      } catch (error) {
        // The stored answer stays: live keeps counting until its TTL, nothing is invented.
        this.logger.warn(
          { err: error },
          'Fiscal provider-mode puller could not read the cloud; keeping the last answer'
        );
        return;
      }
      if (!entry) {
        this.note('none', 'The cloud knows no location for this gateway; no fiscal mode stored');
        return;
      }
      this.state.record([entry]);
      this.note(
        `${entry.locationId}:${entry.isDemo}`,
        entry.isDemo
          ? 'Location is a demo: the real fiscal provider is blocked'
          : 'Location confirmed live by the cloud'
      );
    } finally {
      this.ticking = false;
    }
  }

  /** Logs a change of answer, not every minute. */
  private note(key: string, message: string): void {
    if (this.lastLogged === key) return;
    this.lastLogged = key;
    this.logger.warn({ audit: 'fiscal_provider_mode', answer: key }, message);
  }
}
