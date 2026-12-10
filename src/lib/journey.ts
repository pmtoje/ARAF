/**
 * A request's journey in five steps for list cards: Submitted → Business review → Credit → Offer → Disbursement.
 * Follows the request page's milestones (Pre-disbursement, Payment and Fulfilment are shown as one Disbursement step).
 */
export const JOURNEY = ["Submitted", "Business review", "Credit", "Offer", "Disbursement"] as const;

const AT: Record<string, number> = {
  DRAFT: 0, INITIATOR_CORRECTION: 0,
  BUSINESS_ENDORSEMENT: 1, MO_HEAD_REVIEW: 1, OSS_REVIEW: 1, TEAM_LEAD_REVIEW: 1, HRS_REVIEW: 1, HEAD_OF_UNIT_APPROVAL: 1, RBE_REVIEW: 1,
  CX_CREDIT_REVIEW: 2, FIRST_CREDIT_REVIEW: 2, CREDIT_CORRECTION: 2, SECOND_CREDIT_REVIEW: 2, UNIT_HEAD_REVIEW: 2, DIVISIONAL_HEAD_REVIEW: 2, AMOUNT_CONFIRMATION: 2,
  OFFER_PREPARATION: 3, CO3_PACK_REVIEW: 3, VENDOR_CONFIRMATION: 3,
  DISBURSEMENT_CHECK: 4, DISBURSEMENT_CORRECTION: 4, DISBURSEMENT_BOOKING: 4, DISBURSEMENT_CONFIRMATION: 4, DISBURSEMENT_CLOSURE: 4, PAYMENT_RECONCILIATION: 4, COMPLETION: 4, FULFILMENT: 4,
  COMPLETED: 5, CLOSED: 5,
};

/** Index of the current step (5 = all done). An unknown stage counts as just submitted. */
export function journeyStep(stage: string): number {
  return AT[stage] ?? 1;
}
