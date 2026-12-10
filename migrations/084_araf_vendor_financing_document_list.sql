-- ARAF vendor financing now follows the bank's full document list, in order. Saved checklists (Super Admin
-- overrides) are rebuilt in that order; a code that was already on the checklist keeps its required/optional
-- setting, and a missing code becomes required. Invoice confirmation and the Remita mandate stay optional
-- because the invoice-confirmation workflow and the product rules already gate them.
WITH desired(code, ord) AS (
  VALUES
    ('GSI_FORM', 1),
    ('CUSTOMER_REQUEST_LETTER', 2),
    ('CAC_CERTIFICATE', 3),
    ('GENERATED_OFFER', 4),
    ('SIGNED_OFFER', 5),
    ('UNDATED_CHEQUES', 6),
    ('DOMICILIATION_AGREEMENT', 7),
    ('DOMICILIATION_UNDERTAKING', 8),
    ('RM_MONITORING_PLEDGE', 9),
    ('PROFORMA_INVOICE', 10),
    ('GUARANTOR_FORM', 11),
    ('PRE_DISBURSEMENT', 12),
    ('PROMOTER_VALID_ID', 13),
    ('CALL_MEMO', 14),
    ('ALTMALL_LINE_OF_BUSINESS', 15),
    ('ALTMALL_ONBOARDING_EVIDENCE', 16),
    ('TRUST_RECEIPT', 17),
    ('SET_OFF_AUTHORITY', 18),
    ('REPAYMENT_UNDERTAKING', 19),
    ('RBE_CONCURRENCE', 20),
    ('CREDIT_REPORT', 21),
    ('REMITA_ACTIVATION_EVIDENCE', 22),
    ('INSURANCE_SIGNED', 23),
    ('KYC', 24),
    ('KAFALA_BOND', 25),
    ('LIEN_ON_FINANCED_GOODS', 26),
    ('INVOICE_CONFIRMATION_RESPONSE', 27),
    ('REMITA_MANDATE', 28)
),
existing AS (
  SELECT c.product_code, e.elem->>'code' AS code, coalesce((e.elem->>'required')::boolean, true) AS required
  FROM closing_checklists c
  CROSS JOIN LATERAL jsonb_array_elements(c.items) AS e(elem)
  WHERE c.product_code IN ('VENDOR_FINANCING', 'VENDOR_FINANCING:BUSINESS_OWNER')
)
UPDATE closing_checklists AS c
SET items = (
  SELECT jsonb_agg(jsonb_build_object('code', d.code, 'required', coalesce(ex.required, d.ord <= 26)) ORDER BY d.ord)
  FROM desired d
  LEFT JOIN existing ex ON ex.product_code = c.product_code AND ex.code = d.code
)
WHERE c.product_code IN ('VENDOR_FINANCING', 'VENDOR_FINANCING:BUSINESS_OWNER');

-- WakeeLBoost keeps its own standard pack. If an earlier draft of this migration expanded a saved
-- WakeeLBoost checklist to the ARAF list, drop those vendor-financing-only codes again.
UPDATE closing_checklists AS c
SET items = (
  SELECT jsonb_agg(e.elem ORDER BY e.ord)
  FROM jsonb_array_elements(c.items) WITH ORDINALITY AS e(elem, ord)
  WHERE e.elem->>'code' NOT IN (
    'CUSTOMER_REQUEST_LETTER', 'CAC_CERTIFICATE', 'UNDATED_CHEQUES', 'DOMICILIATION_AGREEMENT', 'DOMICILIATION_UNDERTAKING',
    'RM_MONITORING_PLEDGE', 'PROFORMA_INVOICE', 'GUARANTOR_FORM', 'PROMOTER_VALID_ID', 'CALL_MEMO', 'ALTMALL_LINE_OF_BUSINESS',
    'ALTMALL_ONBOARDING_EVIDENCE', 'TRUST_RECEIPT', 'SET_OFF_AUTHORITY', 'REPAYMENT_UNDERTAKING', 'RBE_CONCURRENCE',
    'CREDIT_REPORT', 'REMITA_ACTIVATION_EVIDENCE', 'KAFALA_BOND', 'LIEN_ON_FINANCED_GOODS', 'INVOICE_CONFIRMATION_RESPONSE'
  )
)
WHERE c.product_code = 'WAKEELBOOST'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(c.items) AS e(elem)
    WHERE e.elem->>'code' IN (
      'CUSTOMER_REQUEST_LETTER', 'CAC_CERTIFICATE', 'UNDATED_CHEQUES', 'DOMICILIATION_AGREEMENT', 'DOMICILIATION_UNDERTAKING',
      'RM_MONITORING_PLEDGE', 'PROFORMA_INVOICE', 'GUARANTOR_FORM', 'PROMOTER_VALID_ID', 'CALL_MEMO', 'ALTMALL_LINE_OF_BUSINESS',
      'ALTMALL_ONBOARDING_EVIDENCE', 'TRUST_RECEIPT', 'SET_OFF_AUTHORITY', 'REPAYMENT_UNDERTAKING', 'RBE_CONCURRENCE',
      'CREDIT_REPORT', 'REMITA_ACTIVATION_EVIDENCE', 'KAFALA_BOND', 'LIEN_ON_FINANCED_GOODS', 'INVOICE_CONFIRMATION_RESPONSE'
    )
  );
