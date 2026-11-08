import { MockFiscalProvider } from '@platform/fiscal-rs/mock';
import type {
  FiscalizationProvider,
  FiscalInvoiceRequest,
  FiscalInvoiceResult,
  FiscalProfileRow,
} from './types.js';

/**
 * Deterministic, offline fiscalization provider for dev/test, now implemented by
 * @platform/fiscal-rs. Every response is marked as a mock (invoice numbers are prefixed `MOCK-`)
 * so it can never be mistaken for a real fiscal document. The mock ignores the endpoint, so the
 * profile is not turned into one.
 */
export class MockFiscalizationProvider implements FiscalizationProvider {
  private readonly mock = new MockFiscalProvider();

  async issueInvoice(
    _profile: FiscalProfileRow,
    request: FiscalInvoiceRequest
  ): Promise<FiscalInvoiceResult> {
    return this.mock.issueInvoice({ baseUrl: null, apiKey: undefined }, request);
  }
}
