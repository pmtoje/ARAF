-- Offer letter issuance (Dec 2026). One record per facility and approved version: the letter generated from the
-- bank's approved template after final approval, the checks it passed (or the issues holding it), its delivery to
-- the customer, and the signed copy. A new approved version supersedes the previous record (kept for audit).

CREATE TABLE offer_issuances (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id      uuid NOT NULL REFERENCES applications(id),
  version_id          uuid NOT NULL,
  -- Final approval this letter rests on.
  approval_decision_id uuid,
  approver_id         uuid REFERENCES staff(id),
  approved_at         timestamptz,
  -- Template and the exact document issued.
  template_id         uuid,
  template_version    int,
  document_id         uuid NOT NULL REFERENCES documents(id),
  document_version    int NOT NULL,
  -- READY: checks passed. HELD: an issue blocks delivery (see issues).
  check_status        text NOT NULL CHECK (check_status IN ('READY','HELD')),
  issues              jsonb NOT NULL DEFAULT '[]',
  -- Delivery: NOT_SENT → QUEUED → SENT (accepted by the e-mail provider) → DELIVERED (provider confirmed), or FAILED.
  recipient_email     text,
  send_status         text NOT NULL DEFAULT 'NOT_SENT' CHECK (send_status IN ('NOT_SENT','QUEUED','SENT','DELIVERED','FAILED')),
  outbox_id           uuid,
  sent_at             timestamptz,
  delivered_at        timestamptz,
  failed_at           timestamptz,
  failure_detail      text,
  resend_count        int NOT NULL DEFAULT 0,
  -- Acceptance: only a valid signed copy (digital signing, or the paper copy uploaded).
  signed_at           timestamptz,
  signed_document_id  uuid REFERENCES documents(id),
  signing_method      text CHECK (signing_method IN ('DIGITAL','PHYSICAL')),
  signature_date      date,
  superseded_at       timestamptz,
  superseded_by       uuid REFERENCES offer_issuances(id),
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  UNIQUE (application_id, version_id)
);
CREATE INDEX offer_issuances_outbox_idx ON offer_issuances(outbox_id) WHERE outbox_id IS NOT NULL;
CREATE INDEX offer_issuances_app_idx ON offer_issuances(application_id);
