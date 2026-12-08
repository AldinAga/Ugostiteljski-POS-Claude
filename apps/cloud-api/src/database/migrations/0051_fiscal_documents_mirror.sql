-- Cloud-side read model of the fiscal documents a Site Gateway issues (fiscal mirror, part A of
-- docs/superpowers/specs/2026-12-08-fiscal-mirror-and-refund-flows-design.md).
--
-- Background: the gateway issues fiscal documents locally and emits fiscal.document.created /
-- fiscal.document.failed through its outbox. Until now the cloud only kept those events in
-- sync_inbox_events as audit, so an owner report could not say how many sales were fiscalized,
-- refunded, or never fiscalized. This table is the queryable copy; the gateway stays the owner
-- and the legal copy of record (no invoice image, QR or signature is mirrored).
--
-- Shape: one row per gateway document. UNIQUE (tenant_id, gateway_document_id) is the
-- idempotency key: the ingest handler inserts with ON CONFLICT DO NOTHING, so a replayed event
-- cannot create a second row, and the same gateway id in two tenants coexists. order_id has no
-- FK on purpose: an offline order may reach the cloud after its fiscal document. location_id has
-- no cascade: a fiscal record must outlive an accidental location delete (the tenant cascade
-- still removes everything when the tenant itself goes).
--
-- CHECKs are part of the CREATE (new table, so nothing to widen): the enums, a non-negative
-- total, and "a succeeded document always carries its PFR invoice number".

CREATE TABLE IF NOT EXISTS "fiscal_documents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "location_id" uuid NOT NULL REFERENCES "locations"("id"),
  "gateway_document_id" varchar(64) NOT NULL,
  "order_id" uuid,
  "order_key" varchar(100),
  "employee_id" uuid,
  "invoice_type" varchar(16) NOT NULL,
  "transaction_type" varchar(8) NOT NULL,
  "status" varchar(20) NOT NULL,
  "total_amount_minor" integer NOT NULL,
  "invoice_number" varchar(100),
  "referent_document_number" varchar(100),
  "sdc_date_time" timestamp with time zone,
  "verification_url" text,
  "tax_items" jsonb,
  "payments" jsonb,
  "cashier" varchar(100),
  "issued_at" timestamp with time zone NOT NULL,
  "received_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_error" text,
  CONSTRAINT "fiscal_documents_invoice_type_chk"
    CHECK ("invoice_type" IN ('Normal', 'Copy', 'Advance', 'Training', 'Proforma')),
  CONSTRAINT "fiscal_documents_transaction_type_chk"
    CHECK ("transaction_type" IN ('Sale', 'Refund')),
  CONSTRAINT "fiscal_documents_status_chk"
    CHECK ("status" IN ('succeeded', 'failed_terminal')),
  CONSTRAINT "fiscal_documents_total_chk" CHECK ("total_amount_minor" >= 0),
  CONSTRAINT "fiscal_documents_succeeded_number_chk"
    CHECK ("status" <> 'succeeded' OR "invoice_number" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_documents_tenant_gateway_doc_idx"
  ON "fiscal_documents" USING btree ("tenant_id", "gateway_document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fiscal_documents_tenant_location_issued_idx"
  ON "fiscal_documents" USING btree ("tenant_id", "location_id", "issued_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fiscal_documents_tenant_invoice_number_idx"
  ON "fiscal_documents" USING btree ("tenant_id", "invoice_number")
  WHERE "invoice_number" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fiscal_documents_tenant_order_idx"
  ON "fiscal_documents" USING btree ("tenant_id", "order_id")
  WHERE "order_id" IS NOT NULL;
