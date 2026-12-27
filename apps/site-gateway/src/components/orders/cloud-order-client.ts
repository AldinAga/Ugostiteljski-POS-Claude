/**
 * The gateway's own, device-authenticated read of an order in the cloud (cloud-api
 * `GET /sync/orders/:id/snapshot`, `POST /sync/orders/:id/adopt`). Adoption takes its money facts
 * from HERE, never from the till (review C1): the till is a LAN client that could send anything,
 * this channel is authenticated with the gateway's own pairing credential and scoped by the
 * cloud to this device's tenant and location.
 */

export interface CloudOrderSnapshot {
  id: string;
  status: string;
  locationId: string;
  tableId: string | null;
  areaId: string | null;
  currency: string;
  businessDate: string | null;
  totalMinor: number;
  paidMinor: number;
  adoptedByDeviceId: string | null;
  /** Opaque version; handed back on the claim so it lands only on what was validated. */
  version: string;
  items: Array<{
    id: string;
    productId: string | null;
    productName: string;
    quantity: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
    status: string;
    note: string | null;
    modifiers: Array<{
      modifierId: string | null;
      name: string;
      priceDeltaMinor: number;
      quantity: number;
    }>;
  }>;
  payments: Array<{
    id: string;
    methodType: string;
    status: string;
    amountMinor: number;
    /** Lines this payment paid in the cloud (split by item); absent on older clouds. */
    allocations?: Array<{ orderItemId: string; amountMinor: number }>;
  }>;
}

export interface CloudOrderClient {
  /**
   * Claims the order for this gateway in the cloud and returns its state. The claim lands only
   * at `tableId` and at exactly the snapshot `version` the gateway validated (review N1).
   */
  adopt(
    orderId: string,
    expected: { tableId: string; version: string }
  ): Promise<CloudOrderSnapshot>;
  /** Reads the order's current state without claiming it. */
  snapshot(orderId: string, opts?: { timeoutMs?: number }): Promise<CloudOrderSnapshot>;
  /** Undoes this gateway's own claim (when it could not finish the adoption). */
  release(orderId: string): Promise<void>;
}

/**
 * The cloud refused the gateway's credential (401/403): a pairing / configuration problem an
 * operator must fix, not an outage -- shown as such instead of "no connection" (review N7).
 */
export class CloudConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudConfigError';
  }
}

/** The cloud could not be asked (WAN down, timeout, 5xx, not paired). Nothing was decided. */
export class CloudUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudUnreachableError';
  }
}

/** The cloud answered and said no (404 not this device's order, 409 closed / adopted elsewhere). */
export class CloudOrderRefusedError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CloudOrderRefusedError';
    this.status = status;
    this.code = code;
  }
}

export interface HttpCloudOrderClientConfig {
  /** cloud-api base incl. the global prefix, e.g. `https://api.example/api/v1`. */
  baseUrl: string;
  deviceId: string;
  credential: string;
  gatewayId: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

export class HttpCloudOrderClient implements CloudOrderClient {
  constructor(private readonly cfg: HttpCloudOrderClientConfig) {}

  adopt(
    orderId: string,
    expected: { tableId: string; version: string }
  ): Promise<CloudOrderSnapshot> {
    return this.request('POST', `/sync/orders/${encodeURIComponent(orderId)}/adopt`, {
      body: expected,
    });
  }

  snapshot(orderId: string, opts: { timeoutMs?: number } = {}): Promise<CloudOrderSnapshot> {
    return this.request('GET', `/sync/orders/${encodeURIComponent(orderId)}/snapshot`, opts);
  }

  async release(orderId: string): Promise<void> {
    await this.request('POST', `/sync/orders/${encodeURIComponent(orderId)}/release`);
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: unknown; timeoutMs?: number } = {}
  ): Promise<CloudOrderSnapshot> {
    const doFetch = this.cfg.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${this.cfg.baseUrl}${path}`, {
        method,
        headers: {
          'X-Gateway-ID': this.cfg.gatewayId,
          'X-Device-ID': this.cfg.deviceId,
          'X-Device-Credential': this.cfg.credential,
          ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.cfg.timeoutMs),
      });
    } catch (error) {
      throw new CloudUnreachableError(
        `Cloud unreachable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (response.ok) return (await response.json()) as CloudOrderSnapshot;
    if (response.status === 404 || response.status === 409) {
      const body = (await response.json().catch(() => ({}))) as {
        code?: unknown;
        message?: unknown;
      };
      throw new CloudOrderRefusedError(
        response.status,
        typeof body.code === 'string'
          ? body.code
          : response.status === 404
            ? 'NOT_FOUND'
            : 'CONFLICT',
        typeof body.message === 'string' ? body.message : `Cloud refused (${response.status})`
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new CloudConfigError(`Cloud refused the gateway credential (${response.status})`);
    }
    // 5xx, anything else: the question was not answered.
    throw new CloudUnreachableError(`Cloud answered ${response.status}`);
  }
}

/** Unpaired gateway: there is no channel to ask the cloud on, so nothing can be adopted. */
export class UnconfiguredCloudOrderClient implements CloudOrderClient {
  adopt(): Promise<CloudOrderSnapshot> {
    return Promise.reject(new CloudConfigError('Gateway is not paired with the cloud'));
  }
  snapshot(): Promise<CloudOrderSnapshot> {
    return Promise.reject(new CloudConfigError('Gateway is not paired with the cloud'));
  }
  release(): Promise<void> {
    return Promise.reject(new CloudConfigError('Gateway is not paired with the cloud'));
  }
}
