/**
 * Real PFR/ESIR client adapter. The wire format, response mapping and error table live in
 * @platform/fiscal-rs (PfrHttpProvider); what stays here is the part the package must not do:
 * turning a stored fiscal profile into an endpoint.
 *
 * NOT production-certified: this has never been run against a real Poreska uprava sandbox or
 * a real certified L-PFR/V-PFR product. Going live requires that hardware/software
 * certification and a real per-device API key -- neither exists in this environment.
 */

import { FiscalProviderError } from '@platform/fiscal-rs';
import { PfrHttpProvider } from '@platform/fiscal-rs/pfr';
import type {
  FiscalizationProvider,
  FiscalInvoiceRequest,
  FiscalInvoiceResult,
  FiscalProfileRow,
} from './types.js';

export type FetchLike = typeof fetch;

export interface HttpFiscalizationProviderOptions {
  timeoutMs?: number;
  fetchFn?: FetchLike;
}

export class HttpFiscalizationProvider implements FiscalizationProvider {
  private readonly pfr: PfrHttpProvider;

  constructor(options: HttpFiscalizationProviderOptions = {}) {
    this.pfr = new PfrHttpProvider(options);
  }

  async issueInvoice(
    profile: FiscalProfileRow,
    request: FiscalInvoiceRequest
  ): Promise<FiscalInvoiceResult> {
    // The real API key is never stored in the business DB (Phase 5 spec §49-51) --
    // fiscal_profiles.api_key_ref only holds the NAME of an environment variable; the raw
    // value is resolved here, on every call, and never persisted or logged. The package never
    // reads process.env, so this lookup cannot move into it.
    const apiKey = profile.api_key_ref ? process.env[profile.api_key_ref] : undefined;

    // The package throws the same code with its own wording. This message is stored in
    // last_error today, so it is thrown here to keep the stored text identical.
    if (!profile.base_url || !apiKey) {
      throw new FiscalProviderError(
        'Fiscal profile is missing base_url, or api_key_ref does not resolve to a set environment variable, for the http provider',
        false,
        'PROFILE_INCOMPLETE'
      );
    }

    return this.pfr.issueInvoice({ baseUrl: profile.base_url, apiKey }, request);
  }
}
