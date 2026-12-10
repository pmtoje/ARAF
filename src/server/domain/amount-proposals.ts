/**
 * Amount proposals (Dec 2026). A credit approver with authority (Second Credit Reviewer, Unit Head, Divisional Head)
 * may propose a LOWER amount than the approved terms, with a reason, e.g. because the customer has a pending facility
 * elsewhere. ARAF records a revised assessment at that amount (same tenor and rules) so the new repayment and DSR are
 * visible, then sends the request to the RM to confirm with the customer:
 *   - Accept: the revised assessment becomes the approved terms (offer, schedule and booking use it);
 *   - Decline (with a note): the approved terms are unchanged.
 * Either way the request returns to the approver who proposed it, to approve, decline or return as usual.
 * The amount can only go down; raising it still needs the RM to resubmit.
 *
 * Bank process flow (Dec 2026): the Unit Head approves before the CX reviewer, so there may be no credit terms yet.
 * The Unit Head can still propose a lower amount; once the RM accepts it, it caps the principal the CX reviewer can
 * assess (never higher than the accepted amount).
 */
import type { Db, Tx } from "../db";
import type { Ctx } from "../context";
import { audit } from "../audit";
import { conflict, gate, invalid } from "../errors";
import { formatKobo } from "../money";
import { chooseAssignee, type AppRow } from "./assignment";
import { computeAffordability, type AffordabilityInput, type AssessmentRules } from "./affordability";
import { notify } from "./notifications";
import { STAGE_LABELS, type Stage } from "./stages";
import { ROLE_LABELS, type Role } from "./roles";
import { completeTask, moveTo, type TaskRow } from "./workflow";
import { approvedRetailAssessment } from "./retail";
import { PLATFORM_MAX_KOBO } from "@/lib/limits";

export interface AmountProposal {
  id: string;
  application_id: string;
  stage: Stage;
  proposed_by: string;
  proposed_by_name: string;
  proposed_role: string;
  from_kobo: string;
  to_kobo: string;
  reason: string;
  assessment_id: string | null;
  status: "PENDING" | "ACCEPTED" | "DECLINED" | "CANCELLED";
  decided_by: string | null;
  decided_by_name: string | null;
  decision_note: string | null;
  created_at: Date;
  decided_at: Date | null;
  outputs: { totalPayableKobo?: number; proposedMonthlyExact?: { n: string; d: string }; dsr?: { percent: string; maxPercent: string; pass: boolean } | null; result?: string } | null;
}

export async function amountProposals(q: Db, appId: string): Promise<AmountProposal[]> {
  return (
    await q.query<AmountProposal>(
      `SELECT p.*, s.full_name AS proposed_by_name, d.full_name AS decided_by_name, ra.outputs
         FROM amount_proposals p JOIN staff s ON s.id = p.proposed_by LEFT JOIN staff d ON d.id = p.decided_by
         LEFT JOIN retail_assessments ra ON ra.id = p.assessment_id
        WHERE p.application_id = $1 ORDER BY p.created_at DESC`,
      [appId],
    )
  ).rows;
}

/** Monthly repayment from an assessment's outputs, in kobo (rounded). */
export function monthlyKobo(out: AmountProposal["outputs"]): number | null {
  const m = out?.proposedMonthlyExact;
  return m ? Math.round(Number(m.n) / Number(m.d)) : null;
}

/** Approver: propose a lower amount (the task completes and the request goes to the RM). */
export async function proposeLowerAmount(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, amountKobo: number | null | undefined, reason: string): Promise<string> {
  if (app.workflow !== "RETAIL") throw invalid("Proposing a new amount is available on retail requests.");
  if (!reason || reason.length < 10) throw invalid("Explain why the amount should be lower (at least 10 characters), e.g. a pending facility elsewhere.", { reason: "Reason required." });
  const approved = await approvedRetailAssessment(tx, app.id);
  if (!approved) {
    if (task.stage !== "UNIT_HEAD_REVIEW") throw gate("There are no approved credit terms on this request yet, so there is no amount to revise.");
    return proposeCeiling(tx, ctx, app, task, amountKobo, reason);
  }
  const current = Number((approved.inputs as AffordabilityInput).principalKobo);
  const requested = Number(app.requested_amount_kobo ?? 0);
  if (!Number.isSafeInteger(amountKobo) || !amountKobo || amountKobo <= 0) throw invalid("Enter the proposed amount.", { proposedAmount: "Enter an amount." });
  if (amountKobo >= current) throw invalid(`The proposed amount must be lower than the current approved amount (${formatKobo(current)}).`, { proposedAmount: "Must be lower than the current amount." });
  if (amountKobo > requested || amountKobo > PLATFORM_MAX_KOBO) throw invalid("The proposed amount cannot exceed what the customer requested.", { proposedAmount: "Too high." });
  const pending = await tx.query("SELECT 1 FROM amount_proposals WHERE application_id = $1 AND status = 'PENDING'", [app.id]);
  if (pending.rowCount) throw conflict("A proposed amount is already waiting for the RM.");

  // Same terms at the lower amount: the repayment is recomputed from the principal (not carried over).
  const input: AffordabilityInput = { ...(approved.inputs as AffordabilityInput), principalKobo: amountKobo, proposedMonthlyObligationKobo: null };
  const rules = approved.rules as AssessmentRules;
  const out = computeAffordability(rules, input);
  if (out.result === "BLOCKED") throw gate(`ARAF cannot assess the request at ${formatKobo(amountKobo)}: ${(out.blockedReasons ?? []).join(" ")}`);
  const ra = await tx.query<{ id: string }>(
    `INSERT INTO retail_assessments (application_id, version_id, kind, engine_version, product_config_id, rules, inputs, outputs, result, assessor_id, assessor_role, created_at)
     VALUES ($1,$2,'REVISION',$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [app.id, app.current_version_id, out.engineVersion, approved.product_config_id, JSON.stringify(rules), JSON.stringify(input), JSON.stringify(out), out.result, ctx.actor!.staffId, task.assignee_role, ctx.now],
  );
  await tx.query(
    `INSERT INTO amount_proposals (application_id, stage, proposed_by, proposed_role, from_kobo, to_kobo, reason, assessment_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [app.id, task.stage, ctx.actor!.staffId, task.assignee_role, current, amountKobo, reason, ra.rows[0].id, ctx.now],
  );
  await completeTask(tx, ctx, task, "PROPOSE_AMOUNT", { fromKobo: current, toKobo: amountKobo, assessmentId: ra.rows[0].id });
  await audit(tx, ctx, {
    action: "AMOUNT_PROPOSED",
    actorRole: task.assignee_role,
    applicationId: app.id,
    stage: task.stage,
    reason,
    details: { fromKobo: current, toKobo: amountKobo, assessmentId: ra.rows[0].id, dsr: out.dsr?.percent ?? null, result: out.result },
  });
  const chosen = await chooseAssignee(tx, app, "AMOUNT_CONFIRMATION");
  await moveTo(tx, ctx, app, "AMOUNT_CONFIRMATION", chosen, `${ROLE_LABELS[task.assignee_role as Role] ?? task.assignee_role} proposes ${formatKobo(amountKobo)} instead of ${formatKobo(current)}: ${reason}`);
  return `Proposed ${formatKobo(amountKobo)} instead of ${formatKobo(current)}. The request is with the RM to confirm with the customer; it comes back to you after.`;
}

/**
 * The most the credit reviewer may assess: the requested amount, or a lower amount the Unit Head proposed before the
 * credit review and the RM accepted (for the current application version).
 */
export async function amountCeiling(q: Db, app: Pick<AppRow, "id" | "requested_amount_kobo" | "current_version_id">): Promise<number> {
  const requested = Number(app.requested_amount_kobo ?? 0);
  const r = (
    await q.query<{ to_kobo: string }>(
      `SELECT p.to_kobo::text FROM amount_proposals p
        WHERE p.application_id = $1 AND p.status = 'ACCEPTED' AND p.assessment_id IS NULL
          AND p.created_at >= coalesce((SELECT created_at FROM application_versions WHERE id = $2), '-infinity')
        ORDER BY p.decided_at DESC LIMIT 1`,
      [app.id, app.current_version_id ?? null],
    )
  ).rows[0];
  return r ? Math.min(requested, Number(r.to_kobo)) : requested;
}

/** Unit Head before the credit review: propose a lower amount than requested (never higher). */
async function proposeCeiling(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, amountKobo: number | null | undefined, reason: string): Promise<string> {
  const current = await amountCeiling(tx, app);
  if (!Number.isSafeInteger(amountKobo) || !amountKobo || amountKobo <= 0) throw invalid("Enter the proposed amount.", { proposedAmount: "Enter an amount." });
  if (amountKobo >= current) throw invalid(`The proposed amount must be lower than ${formatKobo(current)}. It can never be higher.`, { proposedAmount: "Must be lower than the current amount." });
  const pending = await tx.query("SELECT 1 FROM amount_proposals WHERE application_id = $1 AND status = 'PENDING'", [app.id]);
  if (pending.rowCount) throw conflict("A proposed amount is already waiting for the RM.");
  await tx.query(
    `INSERT INTO amount_proposals (application_id, stage, proposed_by, proposed_role, from_kobo, to_kobo, reason, assessment_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8)`,
    [app.id, task.stage, ctx.actor!.staffId, task.assignee_role, current, amountKobo, reason, ctx.now],
  );
  await completeTask(tx, ctx, task, "PROPOSE_AMOUNT", { fromKobo: current, toKobo: amountKobo, beforeCreditReview: true });
  await audit(tx, ctx, { action: "AMOUNT_PROPOSED", actorRole: task.assignee_role, applicationId: app.id, stage: task.stage, reason, details: { fromKobo: current, toKobo: amountKobo, beforeCreditReview: true } });
  const chosen = await chooseAssignee(tx, app, "AMOUNT_CONFIRMATION");
  await moveTo(tx, ctx, app, "AMOUNT_CONFIRMATION", chosen, `${ROLE_LABELS[task.assignee_role as Role] ?? task.assignee_role} proposes ${formatKobo(amountKobo)} instead of ${formatKobo(current)}: ${reason}`);
  return `Proposed ${formatKobo(amountKobo)} instead of ${formatKobo(current)}. The RM confirms with the customer, then it comes back to you. The CX reviewer cannot assess more than the accepted amount.`;
}

/** RM: accept or decline the proposed amount; the request returns to the approver who proposed it. */
export async function decideAmountProposal(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, accept: boolean, note: string | null): Promise<string> {
  const p = (await tx.query<{ id: string; stage: Stage; proposed_by: string; from_kobo: string; to_kobo: string; assessment_id: string | null }>("SELECT * FROM amount_proposals WHERE application_id = $1 AND status = 'PENDING' FOR UPDATE", [app.id])).rows[0];
  if (!p) throw conflict("There is no proposed amount waiting on this request.");
  if (!accept && (!note || note.length < 3)) throw invalid("Say why the customer does not accept the proposed amount.", { reason: "Reason required." });
  await tx.query("UPDATE amount_proposals SET status = $2, decided_by = $3, decision_note = $4, decided_at = $5 WHERE id = $1", [p.id, accept ? "ACCEPTED" : "DECLINED", ctx.actor!.staffId, note, ctx.now]);
  await completeTask(tx, ctx, task, accept ? "ACCEPT_AMOUNT" : "DECLINE_AMOUNT", { proposalId: p.id, toKobo: Number(p.to_kobo) });
  await audit(tx, ctx, {
    action: accept ? "AMOUNT_PROPOSAL_ACCEPTED" : "AMOUNT_PROPOSAL_DECLINED",
    actorRole: task.assignee_role,
    applicationId: app.id,
    stage: task.stage,
    reason: note,
    details: { proposalId: p.id, fromKobo: Number(p.from_kobo), toKobo: Number(p.to_kobo) },
  });
  const chosen = await chooseAssignee(tx, app, p.stage, { preferred: p.proposed_by });
  if (p.stage === "SECOND_CREDIT_REVIEW") app.second_reviewer_id = chosen.staffId;
  const what = accept ? `The RM accepted ${formatKobo(Number(p.to_kobo))}` : `The RM declined ${formatKobo(Number(p.to_kobo))}${note ? `: ${note}` : ""}`;
  const now = formatKobo(Number(accept ? p.to_kobo : p.from_kobo));
  await moveTo(tx, ctx, app, p.stage, chosen, `${what}. ${p.assessment_id ? "Approved terms now" : "Amount for the credit review now"} ${now}.`);
  if (chosen.staffId && chosen.staffId !== p.proposed_by) {
    await notify(tx, ctx.now, { recipientId: p.proposed_by, kind: "AMOUNT_PROPOSAL_DECIDED", title: `${app.ref}: proposed amount ${accept ? "accepted" : "declined"}`, body: `${what}. The request went to another ${STAGE_LABELS[p.stage]} holder.`, applicationId: app.id, link: `/requests/${app.id}`, dedupeKey: `amount-decided:${p.id}` });
  }
  if (!p.assessment_id)
    return accept ? `Accepted ${formatKobo(Number(p.to_kobo))}. The credit review will assess at most this amount; the request is back with the Unit Head.` : "Declined. The amount is unchanged; the request is back with the Unit Head.";
  return accept
    ? `Accepted ${formatKobo(Number(p.to_kobo))}. The offer and repayment schedule will use the new amount; the request is back with the approver.`
    : "Declined. The approved amount is unchanged; the request is back with the approver.";
}

/** The accepted revision that replaces the approved terms (only if made after the latest first credit approval). */
export async function acceptedRevisionAfter(q: Db, appId: string, approvedAt: Date | null) {
  return (
    await q.query(
      `SELECT ra.* FROM amount_proposals p JOIN retail_assessments ra ON ra.id = p.assessment_id
        WHERE p.application_id = $1 AND p.status = 'ACCEPTED' AND ($2::timestamptz IS NULL OR p.created_at > $2)
        ORDER BY p.decided_at DESC LIMIT 1`,
      [appId, approvedAt],
    )
  ).rows[0] ?? null;
}
