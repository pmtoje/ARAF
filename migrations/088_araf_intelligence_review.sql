-- ARAF Intelligence auto-review (Dec 2026). When an RM submits a retail request, ARAF reviews it at once (SeedFi,
-- affordability and product policy, duplicate check) and starts Automatic Statement Analysis (Periculum); the review
-- is updated when Periculum finishes. The verdict is one of:
--   GO       every check passed; the request carries on.
--   JUSTIFY  the RM explains each flagged point; the reviewer cannot move the request on until every point is answered.
--   FIX      returned to the RM to correct (while nobody has acted on it yet), or a Unit Head exception.
-- Each run is kept (never overwritten). A Super Admin switch turns the review on or off.

CREATE TABLE intelligence_reviews (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  uuid NOT NULL REFERENCES applications(id),
  version_id      uuid REFERENCES application_versions(id),
  run_no          int NOT NULL,
  trigger         text NOT NULL CHECK (trigger IN ('SUBMITTED','RESUBMITTED','PERICULUM')),
  verdict         text NOT NULL CHECK (verdict IN ('GO','JUSTIFY','FIX')),
  checks          jsonb NOT NULL,          -- [{key,title,detail,reading,expected,outcome GO|WARN|FIX|EXCEPTED|PENDING|NOT_AVAILABLE,source}]
  items           jsonb NOT NULL,          -- what the RM must do: [{key,kind JUSTIFY|FIX,title,detail}]
  periculum       text NOT NULL CHECK (periculum IN ('PENDING','DONE','NOT_AVAILABLE')),
  returned        boolean NOT NULL DEFAULT false,   -- this run returned the request to the RM
  created_at      timestamptz NOT NULL,
  superseded_at   timestamptz,
  UNIQUE (application_id, run_no)
);
CREATE INDEX intelligence_reviews_app_idx ON intelligence_reviews(application_id, run_no DESC);

-- The RM's answer to each JUSTIFY point. Answers carry forward to later runs for the same point.
CREATE TABLE intelligence_justifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  uuid NOT NULL REFERENCES applications(id),
  item_key        text NOT NULL,
  text            text NOT NULL CHECK (length(trim(text)) >= 20),
  given_by        uuid NOT NULL REFERENCES staff(id),
  given_at        timestamptz NOT NULL,
  review_id       uuid NOT NULL REFERENCES intelligence_reviews(id),
  superseded_at   timestamptz
);
CREATE UNIQUE INDEX intelligence_justifications_live_uq ON intelligence_justifications(application_id, item_key) WHERE superseded_at IS NULL;

-- A Unit Head exception for FIX points the RM cannot fix.
CREATE TABLE intelligence_exceptions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  uuid NOT NULL REFERENCES applications(id),
  review_id       uuid NOT NULL REFERENCES intelligence_reviews(id),
  item_keys       text[] NOT NULL,
  reason          text NOT NULL CHECK (length(trim(reason)) >= 20),
  requested_by    uuid NOT NULL REFERENCES staff(id),
  requested_at    timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','DECLINED','WITHDRAWN')),
  decided_by      uuid REFERENCES staff(id),
  decided_at      timestamptz,
  decision_note   text,
  CHECK (decided_by IS NULL OR decided_by <> requested_by)
);
CREATE UNIQUE INDEX intelligence_exceptions_open_uq ON intelligence_exceptions(application_id) WHERE status = 'REQUESTED';

-- ARAF Intelligence starts the statement analysis and returns requests itself: these are recorded without a staff member.
ALTER TABLE fi_analyses ALTER COLUMN initiated_by DROP NOT NULL;
ALTER TABLE corrections ALTER COLUMN requested_by DROP NOT NULL;

INSERT INTO feature_switches (key, label, enabled, note) VALUES
  ('ARAF_AUTO_REVIEW', 'ARAF Intelligence auto-review on submission', true,
   'Reviews each retail request as soon as the RM submits it and gives Go, Justify or Fix. Off: no review; requests flow as before.')
ON CONFLICT (key) DO NOTHING;
