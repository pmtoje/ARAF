import type { Role } from "./roles";

export const STAGES = [
  "DRAFT",
  "BUSINESS_ENDORSEMENT",
  "MO_HEAD_REVIEW",
  "CX_CREDIT_REVIEW",
  "INITIATOR_CORRECTION",
  "FIRST_CREDIT_REVIEW",
  "CREDIT_CORRECTION",
  "SECOND_CREDIT_REVIEW",
  "UNIT_HEAD_REVIEW",
  "DIVISIONAL_HEAD_REVIEW",
  "OFFER_PREPARATION",
  "CO3_PACK_REVIEW",
  "DISBURSEMENT_CHECK",
  "DISBURSEMENT_CORRECTION",
  "DISBURSEMENT_BOOKING",
  "DISBURSEMENT_CONFIRMATION",
  "DISBURSEMENT_CLOSURE",
  "COMPLETION",
  "VENDOR_CONFIRMATION",
  "CLOSED",
  "REJECTED",
  // Retail Asset Factory
  "OSS_REVIEW",
  "TEAM_LEAD_REVIEW",
  "HRS_REVIEW",
  "HEAD_OF_UNIT_APPROVAL",
  "PAYMENT_RECONCILIATION",
  "FULFILMENT",
  "COMPLETED",
  "WITHDRAWN",
  "EXPIRED",
  // A credit approver proposed a lower amount; the RM confirms with the customer (Dec 2026).
  "AMOUNT_CONFIRMATION",
  // Two-level disbursement (Dec 2026, retail): Level 1 approval, then Level 2 documentation and final booking.
  "INITIAL_DISBURSEMENT_APPROVAL",
  "POST_DISBURSEMENT_DOCS",
  // Pre-disbursement Officer desk: invoice confirmation and CRMS before Disbursement Officer 1.
  "PRE_DISBURSEMENT_REVIEW",
  "PDO_REVIEW",
  "FINAL_BOOKING_INITIATION",
  "FINAL_BOOKING_APPROVAL",
] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABELS: Record<Stage, string> = {
  DRAFT: "Draft",
  BUSINESS_ENDORSEMENT: "Business endorsement",
  MO_HEAD_REVIEW: "Merchant Officer Head review",
  CX_CREDIT_REVIEW: "CX credit review",
  INITIATOR_CORRECTION: "Correction by initiator",
  FIRST_CREDIT_REVIEW: "First credit review",
  CREDIT_CORRECTION: "Credit correction (first reviewer)",
  SECOND_CREDIT_REVIEW: "Second credit review",
  UNIT_HEAD_REVIEW: "Unit Head approval",
  DIVISIONAL_HEAD_REVIEW: "Divisional Head approval",
  OFFER_PREPARATION: "Offer pack preparation",
  CO3_PACK_REVIEW: "Credit Officer 3 pack review",
  DISBURSEMENT_CHECK: "Disbursement check (DO1)",
  DISBURSEMENT_CORRECTION: "Disbursement correction (credit / disbursement reviewer)",
  DISBURSEMENT_BOOKING: "Disbursement booking (DO2)",
  DISBURSEMENT_CONFIRMATION: "Disbursement confirmation (DO1)",
  DISBURSEMENT_CLOSURE: "Disbursement closure (DO2)",
  COMPLETION: "Complete process (post-disbursement confirmation)",
  VENDOR_CONFIRMATION: "RM disbursement confirmation (vendor payment)",
  CLOSED: "Closed",
  REJECTED: "Rejected",
  OSS_REVIEW: "Outlet Service Supervisor preliminary review",
  TEAM_LEAD_REVIEW: "Team Lead first review",
  HRS_REVIEW: "Head of Retail Sales second review",
  HEAD_OF_UNIT_APPROVAL: "Head of Unit business approval",
  PAYMENT_RECONCILIATION: "Payment confirmation and reconciliation",
  FULFILMENT: "RM disbursement confirmation",
  COMPLETED: "Completed (facility servicing)",
  WITHDRAWN: "Withdrawn",
  EXPIRED: "Expired",
  AMOUNT_CONFIRMATION: "Amount confirmation by RM",
  INITIAL_DISBURSEMENT_APPROVAL: "Initial disbursement approval (DO2)",
  POST_DISBURSEMENT_DOCS: "Post-disbursement documents (RM)",
  PDO_REVIEW: "Pre-disbursement Officer review",
  PRE_DISBURSEMENT_REVIEW: "Pre-disbursement checks (PDO)",
  FINAL_BOOKING_INITIATION: "Final booking initiation (DO1)",
  FINAL_BOOKING_APPROVAL: "Final booking approval (DO2)",
};

export const REQUIRED_ACTION: Record<Stage, string> = {
  DRAFT: "Complete and submit request",
  BUSINESS_ENDORSEMENT: "Endorse, reject or return the request",
  MO_HEAD_REVIEW: "Merchant Officer Head review: endorse, return or decline",
  CX_CREDIT_REVIEW: "CX credit review: eligibility, credit assessment, documents and exceptions; recommend, return or decline",
  INITIATOR_CORRECTION: "Correct and resubmit the request",
  FIRST_CREDIT_REVIEW: "Upload 3 credit reports, complete APR/DSR, log invoice and decide",
  CREDIT_CORRECTION: "Resolve the correction or request documents from the initiator",
  SECOND_CREDIT_REVIEW: "Second credit review decision",
  UNIT_HEAD_REVIEW: "Unit Head decision",
  DIVISIONAL_HEAD_REVIEW: "Divisional Head decision",
  OFFER_PREPARATION: "Generate offer and upload signed offer pack",
  CO3_PACK_REVIEW: "Review pack, upload insurance evidence and forward",
  DISBURSEMENT_CHECK: "Check documents, confirm Logged CRMS and select Okay",
  DISBURSEMENT_CORRECTION: "Resolve disbursement correction and resubmit to DO1",
  DISBURSEMENT_BOOKING: "Record disbursement and click Disbursed",
  DISBURSEMENT_CONFIRMATION: "Confirm the post-disbursement documents and continue",
  DISBURSEMENT_CLOSURE: "Close the disbursement and complete the process",
  COMPLETION: "Confirm the post-disbursement documents and queue the closure pack",
  VENDOR_CONFIRMATION: "Upload evidence of delivery or acquisition and confirm vendor payment",
  CLOSED: "—",
  REJECTED: "—",
  OSS_REVIEW: "Review completeness, outlet details and evidence; recommend, return or decline",
  TEAM_LEAD_REVIEW: "First business review: appraisal, proposal, visit, DSR and viability",
  HRS_REVIEW: "Second business review: prior recommendations, compliance and proposed terms",
  HEAD_OF_UNIT_APPROVAL: "Final business approval before credit processing",
  PAYMENT_RECONCILIATION: "Record payment outcome with evidence and reconcile",
  FULFILMENT: "Upload evidence of delivery or acquisition and confirm disbursement",
  COMPLETED: "—",
  WITHDRAWN: "—",
  EXPIRED: "—",
  AMOUNT_CONFIRMATION: "A lower amount was proposed: accept it with the customer or decline it",
  INITIAL_DISBURSEMENT_APPROVAL: "Verify the initiated disbursement, record the transaction confirmation and approve, or return",
  POST_DISBURSEMENT_DOCS: "Upload the asset delivery form and transaction receipt, then submit",
  PDO_REVIEW: "Upload the asset delivery form and transaction receipt the RM provides, verify them and send for final booking",
  PRE_DISBURSEMENT_REVIEW: "Confirm the invoice with the vendor, log the facility on CRMS, then send to Disbursement Officer 1",
  FINAL_BOOKING_INITIATION: "Initiate the final booking and record the booking instructions",
  FINAL_BOOKING_APPROVAL: "Verify the final booking, record the evidence and approve, or return",
};

export const TERMINAL_STAGES: readonly Stage[] = ["CLOSED", "REJECTED", "COMPLETED", "WITHDRAWN", "EXPIRED"];

/** Retail business review stages (business endorsement meaning, never credit approval). */
export const BUSINESS_REVIEW_STAGES: readonly Stage[] = ["BUSINESS_ENDORSEMENT", "MO_HEAD_REVIEW", "OSS_REVIEW", "TEAM_LEAD_REVIEW", "HRS_REVIEW", "HEAD_OF_UNIT_APPROVAL"];

/** Stages whose approval decisions are credit approvals invalidated by material changes. */
export const CREDIT_APPROVAL_STAGES: readonly Stage[] = [
  "CX_CREDIT_REVIEW",
  "FIRST_CREDIT_REVIEW",
  "SECOND_CREDIT_REVIEW",
  "UNIT_HEAD_REVIEW",
  "DIVISIONAL_HEAD_REVIEW",
];

export type TaskAction =
  | "ENDORSE"
  | "APPROVE"
  | "PROCEED"
  | "REJECT"
  | "RETURN"
  | "RESUBMIT"
  | "REQUEST_INITIATOR"
  | "SUBMIT_PACK"
  | "FORWARD"
  | "OKAY"
  | "SEND_FOR_CORRECTION"
  | "DISBURSED"
  | "COMPLETE_PROCESS"
  | "CONFIRM_VENDOR_PAYMENT"
  | "RECOMMEND"
  | "BOOK_FACILITY"
  | "RECONCILE_PAYMENT"
  | "COMPLETE_FULFILMENT"
  | "PROPOSE_AMOUNT"
  | "ACCEPT_AMOUNT"
  | "DECLINE_AMOUNT"
  | "RETURN_TO_UH"
  | "APPROVE_DISBURSEMENT"
  | "SUBMIT_POST_DISBURSEMENT"
  | "VERIFY_DOCUMENTS"
  | "INITIATE_BOOKING"
  | "APPROVE_BOOKING"
  | "CLEAR_PACK";

export const ACTION_LABELS: Record<TaskAction, string> = {
  ENDORSE: "Endorse",
  APPROVE: "Approve",
  PROCEED: "Proceed",
  REJECT: "Reject",
  RETURN: "Return for correction",
  RESUBMIT: "Resubmit",
  REQUEST_INITIATOR: "Request documents from initiator",
  SUBMIT_PACK: "Submit pack to Credit Officer 3",
  FORWARD: "Forward to Disbursement Officer 1",
  OKAY: "Okay",
  SEND_FOR_CORRECTION: "Send for Correction",
  DISBURSED: "Disbursed",
  COMPLETE_PROCESS: "Complete Process",
  CONFIRM_VENDOR_PAYMENT: "Confirm vendor payment and end of process",
  RECOMMEND: "Recommend",
  BOOK_FACILITY: "Book facility",
  RECONCILE_PAYMENT: "Confirm payment reconciled",
  COMPLETE_FULFILMENT: "Confirm disbursement",
  PROPOSE_AMOUNT: "Propose a lower amount",
  ACCEPT_AMOUNT: "Accept the proposed amount",
  DECLINE_AMOUNT: "Decline the proposed amount",
  RETURN_TO_UH: "Return to the Unit Head",
  APPROVE_DISBURSEMENT: "Approve initial disbursement",
  SUBMIT_POST_DISBURSEMENT: "Submit post-disbursement documents",
  VERIFY_DOCUMENTS: "Verified: send for final booking",
  INITIATE_BOOKING: "Initiate final booking",
  APPROVE_BOOKING: "Approve final booking",
  CLEAR_PACK: "Send to Disbursement Officer 1",
};

/** Actions requiring a reason. */
export const REASON_REQUIRED: readonly TaskAction[] = ["REJECT", "RETURN", "REQUEST_INITIATOR", "SEND_FOR_CORRECTION", "PROPOSE_AMOUNT", "DECLINE_AMOUNT", "RETURN_TO_UH"];
/** Credit approval stages at which the holder may propose a lower amount (retail). */
export const AMOUNT_PROPOSAL_STAGES: readonly Stage[] = ["SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"];
/** Business review decisions also require supporting comments. */
export const COMMENT_REQUIRED_STAGES: readonly Stage[] = ["MO_HEAD_REVIEW", "CX_CREDIT_REVIEW", "OSS_REVIEW", "TEAM_LEAD_REVIEW", "HRS_REVIEW", "HEAD_OF_UNIT_APPROVAL"];

/** Allowed actions per stage. Second review depends on the route (Proceed/Reject for routes 2 and 3). */
export function allowedActions(stage: Stage, route: number | null, workflow: string = "WAKEELBOOST"): TaskAction[] {
  if (workflow === "RETAIL") {
    switch (stage) {
      case "OSS_REVIEW":
      case "TEAM_LEAD_REVIEW":
      case "CX_CREDIT_REVIEW":
        return ["RECOMMEND", "RETURN", "REJECT"];
      case "BUSINESS_ENDORSEMENT":
        return ["ENDORSE", "RETURN", "REJECT"];
      case "HRS_REVIEW":
      case "MO_HEAD_REVIEW":
        return ["ENDORSE", "RETURN", "REJECT"];
      case "HEAD_OF_UNIT_APPROVAL":
        return ["APPROVE", "RETURN", "REJECT"];
      case "FIRST_CREDIT_REVIEW":
        // RETURN_TO_UH only where the Unit Head approved before the CX reviewer (checked by the handler).
        return ["APPROVE", "REJECT", "RETURN", "RETURN_TO_UH"];
      case "DISBURSEMENT_BOOKING":
        return ["BOOK_FACILITY", "REJECT"];
      case "INITIAL_DISBURSEMENT_APPROVAL":
        return ["APPROVE_DISBURSEMENT", "RETURN"];
      case "POST_DISBURSEMENT_DOCS":
        return ["SUBMIT_POST_DISBURSEMENT"];
      case "PDO_REVIEW":
        return ["VERIFY_DOCUMENTS"];
      case "PRE_DISBURSEMENT_REVIEW":
        return ["CLEAR_PACK", "RETURN"];
      case "FINAL_BOOKING_INITIATION":
        return ["INITIATE_BOOKING", "RETURN"];
      case "FINAL_BOOKING_APPROVAL":
        return ["APPROVE_BOOKING", "RETURN"];
      case "DISBURSEMENT_CONFIRMATION":
      case "DISBURSEMENT_CLOSURE":
        return ["APPROVE"];
      case "DISBURSEMENT_CHECK":
        return ["OKAY", "SEND_FOR_CORRECTION", "RETURN", "REJECT"];
      case "PAYMENT_RECONCILIATION":
        return ["RECONCILE_PAYMENT"];
      case "FULFILMENT":
        return ["COMPLETE_FULFILMENT"];
      case "VENDOR_CONFIRMATION":
        return [];
      case "AMOUNT_CONFIRMATION":
        return ["ACCEPT_AMOUNT", "DECLINE_AMOUNT"];
      case "SECOND_CREDIT_REVIEW":
        return [...(route === 1 ? (["APPROVE", "REJECT", "RETURN"] as TaskAction[]) : (["PROCEED", "REJECT"] as TaskAction[])), "PROPOSE_AMOUNT"];
      case "UNIT_HEAD_REVIEW":
      case "DIVISIONAL_HEAD_REVIEW":
        return ["APPROVE", "REJECT", "RETURN", "PROPOSE_AMOUNT"];
    }
  }
  switch (stage) {
    case "BUSINESS_ENDORSEMENT":
    case "MO_HEAD_REVIEW":
      return ["ENDORSE", "REJECT", "RETURN"];
    case "CX_CREDIT_REVIEW":
      return ["RECOMMEND", "REJECT", "RETURN"];
    case "INITIATOR_CORRECTION":
      return ["RESUBMIT"];
    case "FIRST_CREDIT_REVIEW":
      return ["APPROVE", "REJECT", "RETURN"];
    case "CREDIT_CORRECTION":
      return ["RESUBMIT", "REQUEST_INITIATOR"];
    case "SECOND_CREDIT_REVIEW":
      return route === 1 ? ["APPROVE", "REJECT", "RETURN"] : ["PROCEED", "REJECT"];
    case "UNIT_HEAD_REVIEW":
    case "DIVISIONAL_HEAD_REVIEW":
      return ["APPROVE", "REJECT", "RETURN"];
    case "OFFER_PREPARATION":
      return ["SUBMIT_PACK"];
    case "CO3_PACK_REVIEW":
      return ["FORWARD", "RETURN"];
    case "DISBURSEMENT_CHECK":
      return ["OKAY", "SEND_FOR_CORRECTION", "REJECT"];
    case "DISBURSEMENT_CORRECTION":
      return ["RESUBMIT"];
    case "DISBURSEMENT_BOOKING":
      return ["DISBURSED", "REJECT"];
    case "COMPLETION":
      return ["COMPLETE_PROCESS"];
    case "VENDOR_CONFIRMATION":
      return ["CONFIRM_VENDOR_PAYMENT"];
    default:
      return [];
  }
}

export interface StageRoleInfo {
  roles: Role[] | "INITIATOR" | "FIRST_REVIEWER";
}

/** Stage label under an approval policy (RETAIL_CX_V1 renames two shared stages). */
export function stageLabel(stage: Stage, policy?: string | null): string {
  if (policy === "RETAIL_CX_V1") {
    if (stage === "FIRST_CREDIT_REVIEW") return "CX credit review";
    if (stage === "TEAM_LEAD_REVIEW") return "Team Lead certification";
  }
  return STAGE_LABELS[stage];
}
