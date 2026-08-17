import { randomUUID } from 'node:crypto';
import type {
  FiscalizationProvider,
  FiscalInvoiceRequest,
  FiscalInvoiceResult,
  FiscalProfileRow,
} from './types.js';

/**
 * Deterministic, offline fiscalization provider for dev/test. Never talks to a real PFR/ESIR
 * device -- there is no certified device or tax registration available in this environment.
 * Every response is clearly marked as a mock (invoice numbers are prefixed `MOCK-`) so it can
 * never be mistaken for a real fiscal document if it somehow reached a receipt.
 */
export class MockFiscalizationProvider implements FiscalizationProvider {
  async issueInvoice(
    _profile: FiscalProfileRow,
    request: FiscalInvoiceRequest,
  ): Promise<FiscalInvoiceResult> {
    const totalAmount = request.items.reduce((sum, item) => sum + item.totalAmount, 0);
    const label = request.items[0]?.labels[0] ?? 'MOCK';

    return {
      invoiceNumber: `MOCK-${request.requestId}`,
      verificationUrl: `https://mock.fiscal.local/v/${request.requestId}`,
      qrCodeBase64: Buffer.from(`mock-qr:${request.requestId}`).toString('base64'),
      signature: randomUUID(),
      taxItems: [{ label, categoryName: 'MOCK', rate: 0, amount: 0 }],
      invoiceImageBase64: null,
      sdcDateTime: new Date().toISOString(),
      totalAmount,
    };
  }
}
