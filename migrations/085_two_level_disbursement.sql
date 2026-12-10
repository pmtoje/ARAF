-- Two-level disbursement (Dec 2026), retail products only (WakeelBoost keeps its process).
--   Level 1: Disbursement Officer 1 initiates the initial disbursement; Disbursement Officer 2 approves it with the
--            external transaction confirmation and evidence. Only then is the disbursement recorded.
--   Level 2: RM uploads the post-disbursement documents (asset confirmation/delivery form, transaction receipt)
--            -> Pre-disbursement Officer verifies -> Disbursement Officer 1 initiates final booking
--            -> Disbursement Officer 2 approves it with evidence. Only then is the facility booked.
-- ARAF never executes the transactions; it records what the officers did in the bank's systems.
-- Requests already past offer pack review keep the earlier flow (disbursement_flow stays NULL).

ALTER TABLE applications ADD COLUMN disbursement_flow text CHECK (disbursement_flow IN ('TWO_LEVEL'));
ALTER TABLE applications ADD COLUMN pdo_id uuid REFERENCES staff(id);

CREATE TABLE disbursement_legs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id     uuid NOT NULL REFERENCES applications(id),
  level              smallint NOT NULL CHECK (level IN (1, 2)),
  status             text NOT NULL CHECK (status IN ('INITIATED','APPROVED','RETURNED')),
  amount_kobo        bigint NOT NULL CHECK (amount_kobo > 0),
  deal_number        text,                -- Core Banking deal number (level 1)
  initiation_ref     text,
  ledger_account     text,
  booking            jsonb,               -- final booking instructions (level 2)
  initiator_remarks  text,
  initiated_by       uuid NOT NULL REFERENCES staff(id),
  initiated_at       timestamptz NOT NULL,
  approved_by        uuid REFERENCES staff(id),
  approved_at        timestamptz,
  transaction_ref    text,
  value_date         date,
  evidence_document_ids uuid[] NOT NULL DEFAULT '{}',
  approver_remarks   text,
  returned_by        uuid REFERENCES staff(id),
  returned_at        timestamptz,
  returned_reason    text,
  -- Maker-checker: the same person never initiates and approves the same leg.
  CHECK (approved_by IS NULL OR approved_by <> initiated_by),
  CHECK (returned_by IS NULL OR returned_by <> initiated_by)
);
-- At most one live (initiated or approved) leg per level, and never two approvals.
CREATE UNIQUE INDEX disbursement_legs_live_uq ON disbursement_legs(application_id, level) WHERE status IN ('INITIATED','APPROVED');
CREATE UNIQUE INDEX disbursement_legs_deal_uq ON disbursement_legs(deal_number) WHERE deal_number IS NOT NULL AND status <> 'RETURNED';
CREATE INDEX disbursement_legs_app_idx ON disbursement_legs(application_id, level);

-- Post-disbursement documentation: every RM submission and the PDO's outcome, never overwritten.
CREATE TABLE post_disbursement_submissions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  uuid NOT NULL REFERENCES applications(id),
  submitted_by    uuid NOT NULL REFERENCES staff(id),
  submitted_at    timestamptz NOT NULL,
  remarks         text,
  documents       jsonb NOT NULL DEFAULT '[]'::jsonb,
  outcome         text CHECK (outcome IN ('VERIFIED','RETURNED')),
  reviewed_by     uuid REFERENCES staff(id),
  reviewed_at     timestamptz,
  review_reason   text,
  checklist       jsonb
);
CREATE INDEX post_disbursement_submissions_app_idx ON post_disbursement_submissions(application_id, submitted_at);

-- Pre-disbursement Officer assignment rules (Super Admin). Most specific wins: originating officer, team,
-- business unit, product, then central (any PDO named centrally). No staff are assumed.
CREATE TABLE pdo_routing_rules (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('ORIGINATOR','TEAM','BUSINESS_UNIT','PRODUCT','CENTRAL')),
  value       text,
  staff_id    uuid NOT NULL REFERENCES staff(id),
  active      boolean NOT NULL DEFAULT true,
  reason      text NOT NULL CHECK (length(trim(reason)) >= 5),
  created_by  uuid REFERENCES staff(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  ended_by    uuid REFERENCES staff(id),
  ended_at    timestamptz,
  CHECK ((kind = 'CENTRAL' AND value IS NULL) OR (kind <> 'CENTRAL' AND value IS NOT NULL))
);
CREATE UNIQUE INDEX pdo_routing_rules_uq ON pdo_routing_rules(kind, coalesce(value, ''), staff_id) WHERE active;

-- The central ("middle") disbursement team: Disbursement Officers who take requests when nobody in the opposite
-- zone is available. Requests never go to an officer in the zone they came from.
CREATE TABLE disbursement_central_officers (
  staff_id   uuid PRIMARY KEY REFERENCES staff(id),
  reason     text NOT NULL CHECK (length(trim(reason)) >= 5),
  added_by   uuid REFERENCES staff(id),
  added_at   timestamptz NOT NULL DEFAULT now()
);

-- Bank process flow: the disbursement changeover is 3:00 pm (was 4:00 pm). Still editable by the Super Admin.
UPDATE disbursement_settings SET cutoff_time = '15:00' WHERE id = 1 AND cutoff_time = '16:00';
ALTER TABLE disbursement_settings ALTER COLUMN cutoff_time SET DEFAULT '15:00';
ALTER TABLE disbursement_settings ADD COLUMN two_level_enabled boolean NOT NULL DEFAULT true;
