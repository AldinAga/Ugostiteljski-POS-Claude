/**
 * Types for the Serbian eFiskalizacija PFR/ESIR local HTTP JSON API.
 *
 * Field names and shapes are taken from the publicly documented PFR/ESIR integrator API
 * (verified request/response examples), not guessed. See
 * docs/superpowers/specs/2026-08-17-fiscalization-design.md for the source grounding and the
 * explicit "not production-certified" caveat -- this is a dev-safe integration layer, not a
 * substitute for real certification.
 */

import type {
  FiscalComplianceMode,
  FiscalInvoiceRequest,
  FiscalInvoiceResult,
} from '@platform/fiscal-rs';

// The wire types, the error class and the compliance-mode type now live in @platform/fiscal-rs.
// They are re-exported so existing imports from './types.js' keep working unchanged.
export type {
  InvoiceType,
  TransactionType,
  PaymentType,
  FiscalInvoiceItem,
  FiscalPayment,
  FiscalInvoiceRequest,
  FiscalTaxItem,
  FiscalInvoiceResult,
  FiscalComplianceMode,
} from '@platform/fiscal-rs';
export { FiscalProviderError } from '@platform/fiscal-rs';

export interface FiscalProfileRow {
  id: string;
  tenant_id: string;
  location_id: string;
  provider: string; // 'mock' | 'http'
  base_url: string | null;
  /**
   * A REFERENCE to the real secret, never the secret itself -- per Phase 5 spec §49-51
   * ("Bez raw secret vrednosti u business bazi"). Concretely: the NAME of an environment
   * variable (e.g. "FISCAL_PROFILE_<id>_API_KEY") that holds the real API key at runtime.
   * The literal key value is never written to this SQLite row.
   */
  api_key_ref: string | null;
  pfr_type: string;
  business_name: string | null;
  tin: string | null;
  active: number;
  fiscal_compliance_mode: FiscalComplianceMode;
  /** A storno of MORE than this (minor units) needs a supervisor approval. 0 or absent = always (the column is NOT NULL; optional only so test fixtures need not carry it). */
  storno_approval_threshold_minor?: number;
  created_at: string;
  updated_at: string;
}

export interface FiscalizationProvider {
  issueInvoice(
    profile: FiscalProfileRow,
    request: FiscalInvoiceRequest
  ): Promise<FiscalInvoiceResult>;
}
