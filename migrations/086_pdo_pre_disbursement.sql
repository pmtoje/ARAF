-- Pre-disbursement Officer desk (Dec 2026), two-level retail disbursement.
--   Before Disbursement Officer 1: after Credit Officer 3 forwards the pack, the PDO confirms the invoice with the vendor
--   (under N20m: call; N20m to N50m: call and email; an onboarded vendor that is active and verified needs no call) and
--   logs the facility on CRMS, then sends it to DO1. DO1 no longer re-attests CRMS for these requests.
--   After Disbursement Officer 2 approves the initial disbursement: the request goes straight to the PDO. The RM
--   provides the asset delivery form and transaction receipt; the PDO uploads them and verifies. The RM's documents are
--   due 2 hours after disbursement, or by 9:00 am the next business day when disbursed at or after 5:00 pm (Lagos).

CREATE TABLE pre_disbursement_checks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  uuid NOT NULL REFERENCES applications(id),
  item            text NOT NULL CHECK (item IN ('INVOICE_CONFIRMED','CRMS_LOGGED')),
  method          text NOT NULL CHECK (method IN ('CALL','CALL_AND_EMAIL','NOT_REQUIRED','EVIDENCE')),
  remarks         text,
  evidence_document_ids uuid[] NOT NULL DEFAULT '{}',
  recorded_by     uuid REFERENCES staff(id),
  recorded_at     timestamptz NOT NULL,
  voided_at       timestamptz,
  voided_reason   text
);
-- One live record per item; a return to the RM voids them so they are done again on the corrected pack.
CREATE UNIQUE INDEX pre_disbursement_checks_live_uq ON pre_disbursement_checks(application_id, item) WHERE voided_at IS NULL;

ALTER TABLE applications ADD COLUMN post_docs_due_at timestamptz;
