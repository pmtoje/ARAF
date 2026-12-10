-- WakeelBoost cases migrated into ARAF after migration 006's one-time ledger backfill did not get a
-- request_ledger row. The ledger feeds the RM daily wallet and retail reporting, so backfill one immutable
-- row per submitted application. Idempotent: existing rows are left untouched and new cases are skipped.
INSERT INTO request_ledger (application_id, initiator_id, initiator_role, submitted_at, lagos_date, requested_amount_kobo, product_code, product_label, customer_name, latest_requested_amount_kobo)
SELECT a.id, a.initiator_id, a.initiator_role, a.submitted_at, (a.submitted_at AT TIME ZONE 'Africa/Lagos')::date,
       coalesce(v1.requested_amount_kobo, a.requested_amount_kobo), a.product_code, a.product_label, a.customer_name, a.requested_amount_kobo
  FROM applications a
  LEFT JOIN LATERAL (
    SELECT requested_amount_kobo
      FROM application_versions v
     WHERE v.application_id = a.id AND v.submitted_at IS NOT NULL
     ORDER BY v.version_no
     LIMIT 1
  ) v1 ON true
 WHERE a.workflow = 'WAKEELBOOST'
   AND a.submitted_at IS NOT NULL
   AND coalesce(v1.requested_amount_kobo, a.requested_amount_kobo) > 0
   AND NOT EXISTS (SELECT 1 FROM request_ledger l WHERE l.application_id = a.id)
ON CONFLICT (application_id) DO NOTHING;
