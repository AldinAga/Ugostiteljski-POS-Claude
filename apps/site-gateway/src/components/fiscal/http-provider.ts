/**
 * Real PFR/ESIR client, implementing the local HTTP JSON API documented by PFR/ESIR
 * integrators (verified request/response shapes -- see
 * docs/superpowers/specs/2026-08-17-fiscalization-design.md). Talks to the security element's
 * own local HTTP server (typically http://127.0.0.1:<port> on the restaurant's network),
 * never to a cloud endpoint directly.
 *
 * NOT production-certified: this has never been run against a real Poreska uprava sandbox or
 * a real certified L-PFR/V-PFR product. Going live requires that hardware/software
 * certification and a real per-device API key -- neither exists in this environment.
 */

import type {
  FiscalizationProvider,
  FiscalInvoiceRequest,
  FiscalInvoiceResult,
  FiscalProfileRow,
  FiscalTaxItem,
} from './types.js';
import { FiscalProviderError } from './types.js';

export type FetchLike = typeof fetch;

export interface HttpFiscalizationProviderOptions {
  timeoutMs?: number;
  fetchFn?: FetchLike;
}

export class HttpFiscalizationProvider implements FiscalizationProvider {
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(options: HttpFiscalizationProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async issueInvoice(
    profile: FiscalProfileRow,
    request: FiscalInvoiceRequest
  ): Promise<FiscalInvoiceResult> {
    // The real API key is never stored in the business DB (Phase 5 spec §49-51) --
    // fiscal_profiles.api_key_ref only holds the NAME of an environment variable; the raw
    // value is resolved here, at call time, and never persisted or logged.
    const apiKey = profile.api_key_ref ? process.env[profile.api_key_ref] : undefined;

    if (!profile.base_url || !apiKey) {
      throw new FiscalProviderError(
        'Fiscal profile is missing base_url, or api_key_ref does not resolve to a set environment variable, for the http provider',
        false,
        'PROFILE_INCOMPLETE'
      );
    }

    const body = {
      invoiceRequest: {
        invoiceType: request.invoiceType,
        transactionType: request.transactionType,
        ...(request.referentDocumentNumber
          ? { referentDocumentNumber: request.referentDocumentNumber }
          : {}),
        ...(request.referentDocumentDT ? { referentDocumentDT: request.referentDocumentDT } : {}),
        ...(request.buyerId ? { buyerId: request.buyerId } : {}),
        payment: request.payment.map((p) => ({ amount: p.amount, paymentType: p.paymentType })),
        items: request.items.map((item) => ({
          name: item.name,
          labels: item.labels,
          totalAmount: item.totalAmount,
          unitPrice: item.unitPrice,
          quantity: item.quantity,
        })),
        ...(request.cashier ? { cashier: request.cashier } : {}),
      },
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(`${profile.base_url}/api/invoices`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          RequestId: request.requestId,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      // Network failure / timeout / connection refused (e.g. ESIR agent not running) --
      // always safe to retry with the same requestId.
      const message =
        error instanceof Error ? error.message : 'Unknown fiscal provider network error';
      throw new FiscalProviderError(message, true, 'NETWORK_ERROR');
    } finally {
      clearTimeout(timeout);
    }

    if (response.status === 204) {
      throw new FiscalProviderError(
        'PFR returned 204 No Content for invoice issuance',
        true,
        'EMPTY_RESPONSE',
        204
      );
    }

    let payload: any;
    try {
      payload = await response.json();
    } catch {
      throw new FiscalProviderError(
        'PFR response was not valid JSON',
        response.status >= 500,
        'INVALID_RESPONSE_BODY',
        response.status
      );
    }

    if (!response.ok) {
      // 4xx (bad request/validation) is not retryable -- the same payload will fail again.
      // 5xx (element/backend failure) is retryable.
      const retryable = response.status >= 500;
      const message =
        typeof payload?.messages === 'string'
          ? payload.messages
          : `PFR returned HTTP ${response.status}`;
      throw new FiscalProviderError(
        message,
        retryable,
        payload?.errorCode ?? String(response.status),
        response.status
      );
    }

    const taxItems: FiscalTaxItem[] = Array.isArray(payload.taxItems)
      ? payload.taxItems.map((t: any) => ({
          label: t.label,
          categoryName: t.categoryName,
          rate: t.rate,
          amount: t.amount,
        }))
      : [];

    return {
      invoiceNumber: payload.invoiceNumber,
      verificationUrl: payload.verificationUrl,
      qrCodeBase64: payload.verificationQRCode,
      signature: payload.signature,
      taxItems,
      // journal is intentionally never surfaced here -- it must never be printed.
      invoiceImageBase64: payload.invoiceImagePngBase64 ?? payload.invoiceImageHtml ?? null,
      sdcDateTime: payload.sdcDateTime,
      totalAmount: payload.totalAmount,
    };
  }
}
