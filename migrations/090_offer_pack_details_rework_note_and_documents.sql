-- Disbursement/offer-pack details captured before the pack is submitted, the RM's rework note, and two
-- additional documents the RMs upload with the pack (booking memo and CRMS schedule).

ALTER TABLE applications ADD COLUMN IF NOT EXISTS customer_account_number text;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS disbursement_ledger_account text;

-- Backfill from what was already captured at origination or booking.
UPDATE applications
SET customer_account_number = repayment_account->>'accountNumber'
WHERE customer_account_number IS NULL AND repayment_account->>'accountNumber' IS NOT NULL;

UPDATE applications a
SET disbursement_ledger_account = b.disbursement_ledger_account
FROM booking_details b
WHERE b.application_id = a.id AND a.disbursement_ledger_account IS NULL;

ALTER TABLE corrections ADD COLUMN IF NOT EXISTS rework_note text;
ALTER TABLE corrections ADD COLUMN IF NOT EXISTS rework_note_at timestamptz;

-- Add the new documents to every saved retail checklist that does not already list them. New products use
-- the updated defaults in closing-checklist.ts. WakeeLBoost keeps its own standard pack.
WITH desired(code, ord) AS (
  VALUES ('CALL_MEMO', 0), ('BOOKING_MEMO', 1), ('CRMS_SCHEDULE', 2)
)
UPDATE closing_checklists c
SET items = (
  SELECT jsonb_agg(z.elem ORDER BY z.ord)
  FROM (
    SELECT e.elem, e.ord
    FROM jsonb_array_elements(c.items) WITH ORDINALITY AS e(elem, ord)
    UNION ALL
    SELECT jsonb_build_object('code', d.code, 'required', true), 1000 + d.ord
    FROM desired d
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.items) x WHERE x->>'code' = d.code)
  ) z
)
WHERE c.product_code <> 'WAKEELBOOST';
