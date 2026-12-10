-- Bank process flow (Dec 2026), approval order on the CX route: Team Lead → Unit Head → CX reviewer → Divisional Head.
-- The route change itself is published once per product by the application (approval-workflows.ts,
-- adoptUnitHeadFirst), because stored definitions may be in the version 1 format that only the code can read.
-- Here: the Unit Head may propose a lower amount before any credit assessment exists, so an amount proposal need not
--    carry a recalculated assessment.

ALTER TABLE amount_proposals ALTER COLUMN assessment_id DROP NOT NULL;
