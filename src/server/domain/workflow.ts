/**
 * Workflow domain module (server-side only): WakeelBoost (legacy) and retail cases share this engine;
 * retail-specific stages live in retail.ts / retail-ops.ts.
 *
 * Every transition runs in a single database transaction that:
 *   1. claims an idempotency key (duplicate submissions replay the first result),
 *   2. locks the application and the open task (concurrency guard + optional lock_version check),
 *   3. verifies the actor is the task assignee AND still holds the task's role,
 *   4. records the decision against the exact application version and document pack reviewed,
 *   5. completes the task and opens the next one (assignment stored once, here),
 *   6. writes audit events and outbox notifications.
 * See docs/WORKFLOW.md for the state map.
 */
import { freezeOriginator, resolveOriginator } from "./booking-directory";
import { emitFacilityEvent } from "../autopilot";
import { generateClosingDocuments, queueClosingDocuments } from "./closing-docs";
import { promptInsurance } from "./insurance";
import { disbursementBlockers, missingRequired } from "./closing-checklist";
import { hasAcquisitionEvidence } from "./retail-ops";
import { ACQUISITION_EVIDENCE_MESSAGE } from "./documents";
import { reopenReviewerAcknowledgements, requireExceptionAck, requireExceptionConcurrence, settleCreditException } from "./credit-exception";
import { enterTeamLeadReview } from "./photo-review";
import { activeHold, bookingBlockers } from "./cad";
import { checkVerification, recordVerification } from "./verification";
import type { VerificationInput } from "@/lib/approval-checklists";
import type { Tx } from "../db";
import { withTx } from "../db";
import type { Ctx } from "../context";
import { audit, auditOutsideTx } from "../audit";
import { config } from "../config";
import { decryptField, encryptField, hmac } from "../crypto";
import { DomainError, conflict, forbidden, gate, invalid, notFound } from "../errors";
import { last4 } from "../mask";
import { formatKobo } from "../money";
import { addDaysToDateString, isValidDateString, lagosDate, formatLagos } from "../time";
import { enqueueEmail } from "../notify/outbox";
import { simpleEmail, caseLink } from "../notify/templates";
import { notify, notifyRoleHolders } from "./notifications";
import {
  BVN_RE,
  TIN_RE,
  assetCostKobo,
  displayCustomerName,
  draftDataSchema,
  materialDigest,
  validateForSubmission,
  type ApplicantType,
  type DraftData,
} from "./application-data";
import { type AppRow, chooseAssignee, openTask, refreshInitiatorScope, type Chosen } from "./assignment";
import { holdsRole } from "./access";
import { approvedAssessment, latestAssessment } from "./assessment";
import { activeCalculator, calculatorUsableForApproval, findCalculator } from "./apr/registry";
import { currentCleanDocuments } from "./documents";
import { isInitiatorRole, isLegacyInitiatorRole, type InitiatorRole } from "./roles";
import { routeForAmount } from "./routing";
import { overPlatformMax, PLATFORM_MAX_MESSAGE } from "@/lib/limits";
import { creditBandForApp, pinWorkflow } from "./approval-workflows";
import { pricingSettingsAt } from "./pricing";
import { pinRouting, resolveRouting } from "./rm-routing";
import { BUSINESS_REVIEW_STAGES, COMMENT_REQUIRED_STAGES, CREDIT_APPROVAL_STAGES, REASON_REQUIRED, STAGE_LABELS, allowedActions, type Stage, type TaskAction } from "./stages";
import { LEGACY_REF_PREFIX, PLATFORM_NAME } from "../brand";
import { enterRetailStage, retailDispatch, retailResubmit, retailRoute, ROUTING_RULES, submitRetail } from "./retail";
import { nextStage, routeFor, type ApprovalStage, type ResolvedRoute } from "@/lib/approval-workflow";
import { definitionForApp } from "./approval-workflows";
import { recordRequestLedger } from "./wallet";
import { adoptTwoLevel } from "./two-level";
import { enterPreDisbursement } from "./pdo-desk";

export interface ActionResult {
  applicationId: string;
  stage: Stage;
  message: string;
  replayed?: boolean;
}

// ------------------------------------------------------------------ helpers

const uuidRe = /^[0-9a-f-]{36}$/i;


export async function lockApp(tx: Tx, appId: string): Promise<AppRow> {
  if (!uuidRe.test(appId)) throw notFound("Request not found.");
  const r = await tx.query<AppRow>("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [appId]);
  if (!r.rows[0]) throw notFound("Request not found.");
  return r.rows[0];
}

export async function persistApp(tx: Tx, app: AppRow, now: Date) {
  await tx.query(
    `UPDATE applications SET stage=$2, status=$3, route=$4, current_version_id=$5, requested_amount_kobo=$6, customer_name=$7,
       selected_rbe_id=$8, endorser_id=$9, first_reviewer_id=$10, second_reviewer_id=$11, pack_co3_id=$12, do1_id=$13, do2_id=$14,
       active_correction_id=$15, customer_id=$16, lock_version = lock_version + 1, updated_at=$17,
       oss_reviewer_id=$18, team_lead_id=$19, hrs_id=$20, hou_id=$21, team=$22, outlet_location_id=$23, assigned_rm_id=$24,
       customer_profile=$25, financing_structure=$26, product_config_id=$27, location_snapshot=$28, origination_location_id=$29,
       mo_head_id=$30, region=$31, business_unit=$32
     WHERE id=$1`,
    [
      app.id, app.stage, app.status, app.route, app.current_version_id, app.requested_amount_kobo, app.customer_name,
      app.selected_rbe_id, app.endorser_id, app.first_reviewer_id, app.second_reviewer_id, app.pack_co3_id, app.do1_id, app.do2_id,
      app.active_correction_id, app.customer_id, now,
      app.oss_reviewer_id ?? null, app.team_lead_id ?? null, app.hrs_id ?? null, app.hou_id ?? null, app.team ?? null, app.outlet_location_id ?? null,
      app.assigned_rm_id ?? null, app.customer_profile ?? null, app.financing_structure ?? null, app.product_config_id ?? null,
      app.location_snapshot ? JSON.stringify(app.location_snapshot) : null, app.origination_location_id ?? null,
      app.mo_head_id ?? null,
      app.region ?? null, app.business_unit ?? null,
    ],
  );
}

function statusForStage(stage: Stage, current: string): AppRow["status"] {
  if (stage === "REJECTED") return "REJECTED";
  if (stage === "CLOSED") return "CLOSED";
  if (stage === "COMPLETED") return "COMPLETED";
  if (stage === "WITHDRAWN") return "WITHDRAWN";
  if (stage === "EXPIRED") return "EXPIRED";
  if (stage === "DRAFT") return "DRAFT";
  if (current === "BOOKED") return "BOOKED";
  return "IN_PROGRESS";
}

export async function moveTo(tx: Tx, ctx: Ctx, app: AppRow, stage: Stage, chosen: Chosen | null, note?: string) {
  const from = app.stage;
  app.stage = stage;
  app.status = statusForStage(stage, app.status);
  await audit(tx, ctx, { action: "STAGE_CHANGED", applicationId: app.id, stage, details: { from, to: stage } });
  // ARAF Autopilot: recorded in this transaction, dispatched by the worker only if the change commits.
  await emitFacilityEvent(tx, { applicationId: app.id, event: "STAGE_CHANGED", stage, payload: { from, to: stage }, at: ctx.now });
  await settleCreditException(tx, app.id, stage, ctx.now);
  if (stage === "OFFER_PREPARATION") {
    await queueClosingDocuments(tx, app.id, app.current_version_id, ctx.now);
    await promptInsurance(tx, app.id, ctx.now);
  }
  if (stage === "TEAM_LEAD_REVIEW") await enterTeamLeadReview(tx, app, ctx.now);
  if (chosen) return openTask(tx, ctx, app, stage, chosen, note);
  return null;
}

export async function idempotent(
  tx: Tx,
  ctx: Ctx,
  key: string,
  action: string,
  appId: string | null,
  fn: () => Promise<ActionResult>,
): Promise<ActionResult> {
  if (!key || key.length < 8 || key.length > 100) throw invalid("Missing or invalid idempotency key.");
  const ins = await tx.query(
    `INSERT INTO idempotency_keys (key, staff_id, action, application_id, created_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (key) DO NOTHING RETURNING key`,
    [key, ctx.actor!.staffId, action, appId, ctx.now],
  );
  if (!ins.rowCount) {
    const ex = (await tx.query("SELECT * FROM idempotency_keys WHERE key = $1", [key])).rows[0];
    if (!ex || ex.staff_id !== ctx.actor!.staffId || ex.action !== action) throw conflict("Duplicate request key.");
    if (!ex.result) throw conflict("This request is already being processed.");
    return { ...(ex.result as ActionResult), replayed: true };
  }
  const result = await fn();
  await tx.query("UPDATE idempotency_keys SET result = $2 WHERE key = $1", [key, JSON.stringify(result)]);
  return result;
}

/** Explicit meaning of a decision: business endorsement and credit approval are never conflated. */
export function decisionKind(stage: string, action: string): string {
  if (action === "REJECT") return "DECLINE";
  if (["RETURN", "REQUEST_INITIATOR", "SEND_FOR_CORRECTION", "RETURN_TO_UH"].includes(action)) return "CORRECTION";
  if ((BUSINESS_REVIEW_STAGES as readonly string[]).includes(stage)) return "BUSINESS_REVIEW";
  if (["CX_CREDIT_REVIEW", "FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW", "CREDIT_CORRECTION"].includes(stage)) return "CREDIT";
  if (["INITIATOR_CORRECTION", "OFFER_PREPARATION", "VENDOR_CONFIRMATION", "FULFILMENT"].includes(stage)) return "INITIATOR";
  return "OPERATIONAL";
}

export async function recordDecision(
  tx: Tx,
  ctx: Ctx,
  app: AppRow,
  task: TaskRow,
  action: string,
  reason: string | null,
  assessmentId: string | null = null,
  retailAssessmentId: string | null = null,
) {
  const docs = await currentCleanDocuments(tx, app.id);
  await tx.query(
    `INSERT INTO decisions (application_id, task_id, version_id, assessment_id, stage, actor_id, actor_role, action, reason, reviewed_documents, created_at,
       decision_kind, product_config_id, retail_assessment_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      app.id, task.id, task.version_id ?? app.current_version_id, assessmentId, task.stage, ctx.actor!.staffId, task.assignee_role, action, reason,
      JSON.stringify(docs.map((d) => ({ id: d.id, category: d.category, version: d.version_no, filename: d.filename }))), ctx.now,
      decisionKind(task.stage, action), app.product_config_id ?? null, retailAssessmentId,
    ],
  );
}

export async function completeTask(tx: Tx, ctx: Ctx, task: TaskRow, outcome: string, attestation: Record<string, unknown> = {}) {
  await tx.query(
    `UPDATE tasks SET status='COMPLETED', completed_at=$2, completed_by=$3, outcome=$4, attestation=$5 WHERE id=$1`,
    [task.id, ctx.now, ctx.actor!.staffId, outcome, JSON.stringify(attestation)],
  );
}

export interface TaskRow {
  id: string;
  application_id: string;
  stage: Stage;
  assignee_role: string;
  assignee_id: string | null;
  status: string;
  version_id: string | null;
  assigned_at: Date | null;
  entered_at: Date;
}

export async function staffEmail(tx: Tx, id: string | null): Promise<string | null> {
  if (!id) return null;
  return (await tx.query<{ email: string }>("SELECT email FROM staff WHERE id = $1", [id])).rows[0]?.email ?? null;
}

export function retentionDate(now: Date) {
  const d = lagosDate(now);
  const [y, m, day] = d.split("-");
  return `${Number(y) + config.retentionYears}-${m}-${day === "29" && m === "02" ? "28" : day}`;
}

// ------------------------------------------------------------------ drafts

export interface DirectorFormRow {
  id?: string | null; // existing director row id (to keep BVN when the field is left blank)
  fullName: string;
  bvn?: string | null;
}
export interface DraftInput {
  data: Partial<DraftData>;
  bvn?: string | null;
  tin?: string | null;
  directors?: DirectorFormRow[];
  expectedLockVersion?: number | null;
}

export async function createDraft(ctx: Ctx, p: { initiatorRole: string; applicantType: ApplicantType; customerCategory?: string | null; daoCode?: string | null; branchCode?: string | null }) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  if (!isLegacyInitiatorRole(p.initiatorRole)) throw forbidden("WakeelBoost is initiated by Relationship Managers, Agent Network Managers and Merchant Officers.");
  if (!["INDIVIDUAL", "ENTERPRISE", "LIMITED"].includes(p.applicantType)) throw invalid("Choose Individual, Enterprise or Limited.");
  // WakeelBoost is merchant financing: business owners only (enforced here, not only by the product cards).
  if (p.customerCategory && p.customerCategory !== "BUSINESS_OWNER") throw invalid("WakeelBoost is available to business owners only.", { customerCategory: "Not available to salaried individuals." });
  return withTx(async (tx) => {
    const ra = (
      await tx.query(
        `SELECT ra.region, ra.business_unit FROM role_assignments ra JOIN staff s ON s.id = ra.staff_id
          WHERE ra.staff_id = $1 AND ra.role = $2 AND ra.active AND s.status = 'ACTIVE'`,
        [actor.staffId, p.initiatorRole],
      )
    ).rows[0];
    if (!ra) throw forbidden("You do not hold the selected initiator role.");
    // Product Settings: availability and origination roles.
    const product = (await tx.query<{ name: string; active: boolean; origination_roles: string[] | null }>("SELECT name, active, origination_roles FROM products WHERE code = 'WAKEELBOOST'")).rows[0];
    if (product && !product.active) throw invalid("WakeelBoost is not open for new applications.");
    if (product?.origination_roles && !product.origination_roles.includes(p.initiatorRole)) throw forbidden("WakeelBoost is not available for origination by your role.");
    const seq = (await tx.query<{ n: string }>("SELECT nextval('application_ref_seq') AS n")).rows[0].n;
    if (p.initiatorRole === "DELIGHT_OFFICER") throw invalid("Delight Officers initiate retail products only.");
    const ref = `${LEGACY_REF_PREFIX}-${lagosDate(ctx.now).slice(0, 4)}-${String(seq).padStart(6, "0")}`;
    const originator = await resolveOriginator(tx, ctx, { staffId: actor.staffId, typedDao: p.daoCode, typedBranch: p.branchCode, region: ra.region, businessUnit: ra.business_unit });
    const daoCode = originator.daoCode;
    const app = (
      await tx.query<{ id: string }>(
        `INSERT INTO applications (ref, applicant_type, initiator_id, initiator_role, region, business_unit, status, stage, created_at, updated_at, workflow, product_code, product_label, customer_profile, originator)
         VALUES ($1,$2,$3,$4,$5,$6,'DRAFT','DRAFT',$7,$7,'WAKEELBOOST','WAKEELBOOST','WakeelBoost','BUSINESS_OWNER',$8) RETURNING id`,
        [ref, p.applicantType, actor.staffId, p.initiatorRole, ra.region, ra.business_unit, ctx.now, JSON.stringify(originator)],
      )
    ).rows[0];
    await tx.query(
      `INSERT INTO application_versions (application_id, version_no, data, created_by, created_at) VALUES ($1,1,$2,$3,$4)`,
      [app.id, JSON.stringify(draftDataSchema.parse({ daoCode, branchCode: originator.branchCode ?? "" })), actor.staffId, ctx.now],
    );
    await audit(tx, ctx, { action: "DRAFT_CREATED", actorRole: p.initiatorRole, applicationId: app.id, stage: "DRAFT", details: { ref, applicantType: p.applicantType, productCode: "WAKEELBOOST", customerCategory: "BUSINESS_OWNER" } });
    return { id: app.id, ref };
  });
}

export interface VersionRow {
  id: string;
  application_id: string;
  version_no: number;
  data: DraftData;
  bvn_enc: string | null;
  bvn_last4: string | null;
  tin_enc: string | null;
  tin_last4: string | null;
  requested_amount_kobo: string | null;
  material_digest: string | null;
  submitted_at: Date | null;
}

export async function workingVersion(tx: Tx, appId: string): Promise<VersionRow | null> {
  return (await tx.query<VersionRow>("SELECT * FROM application_versions WHERE application_id = $1 AND submitted_at IS NULL", [appId])).rows[0] ?? null;
}

/** Ensure a working (unsubmitted) version exists, cloning the current submitted version when correcting. */
export async function ensureWorkingVersion(tx: Tx, ctx: Ctx, app: AppRow): Promise<VersionRow> {
  const w = await workingVersion(tx, app.id);
  if (w) return w;
  if (!app.current_version_id) throw new Error("No version to clone");
  const cur = (await tx.query<VersionRow>("SELECT * FROM application_versions WHERE id = $1", [app.current_version_id])).rows[0];
  const ins = await tx.query<VersionRow>(
    `INSERT INTO application_versions (application_id, version_no, data, bvn_enc, bvn_last4, tin_enc, tin_last4, requested_amount_kobo, created_by, created_at)
     SELECT application_id, (SELECT max(version_no)+1 FROM application_versions WHERE application_id = $1), data, bvn_enc, bvn_last4, tin_enc, tin_last4,
            requested_amount_kobo, $3, $4 FROM application_versions WHERE id = $2 RETURNING *`,
    [app.id, cur.id, ctx.actor!.staffId, ctx.now],
  );
  await tx.query(
    `INSERT INTO application_directors (version_id, position, full_name, bvn_enc, bvn_last4)
     SELECT $2, position, full_name, bvn_enc, bvn_last4 FROM application_directors WHERE version_id = $1`,
    [cur.id, ins.rows[0].id],
  );
  return ins.rows[0];
}

export async function assertCanEdit(tx: Tx, ctx: Ctx, app: AppRow) {
  const actor = ctx.actor!;
  if (app.initiator_id !== actor.staffId) throw forbidden("Only the initiator can edit this request.");
  if (!(await holdsRole(tx, actor.staffId, app.initiator_role))) throw forbidden("Your initiator role is no longer active.");
  if (app.stage === "DRAFT") return;
  if (app.stage === "INITIATOR_CORRECTION") {
    const t = (await tx.query("SELECT * FROM tasks WHERE application_id = $1 AND status = 'OPEN'", [app.id])).rows[0];
    if (t && t.assignee_id === actor.staffId) return;
  }
  throw forbidden("This request cannot be edited at its current stage.");
}

export async function saveDraft(ctx: Ctx, appId: string, input: DraftInput) {
  if (!ctx.actor) throw forbidden();
  return withTx(async (tx) => {
    const app = await lockApp(tx, appId);
    if (app.workflow === "RETAIL") throw invalid("Use the retail application form for this request.");
    await assertCanEdit(tx, ctx, app);
    if (input.expectedLockVersion != null && input.expectedLockVersion !== app.lock_version) {
      throw conflict("This request was changed elsewhere. Reload and try again.");
    }
    const v = await ensureWorkingVersion(tx, ctx, app);
    const parsed = draftDataSchema.safeParse({ ...v.data, ...input.data });
    if (!parsed.success) throw invalid("Some fields are not valid.", Object.fromEntries(parsed.error.issues.map((i) => [i.path.join("."), i.message])));
    const data = parsed.data;
    const errors: Record<string, string> = {};
    let bvnEnc = v.bvn_enc;
    let bvnL4 = v.bvn_last4;
    let tinEnc = v.tin_enc;
    let tinL4 = v.tin_last4;
    if (input.bvn) {
      const b = input.bvn.replace(/\s/g, "");
      if (!BVN_RE.test(b)) errors.bvn = "BVN must be 11 digits.";
      else {
        bvnEnc = encryptField(b);
        bvnL4 = last4(b);
      }
    }
    if (input.tin) {
      const t = input.tin.replace(/\s/g, "");
      if (!TIN_RE.test(t)) errors.tin = "TIN must be 8–14 digits (optionally followed by -NNNN).";
      else {
        tinEnc = encryptField(t);
        tinL4 = last4(t);
      }
    }
    if (app.applicant_type === "LIMITED") {
      bvnEnc = null;
      bvnL4 = null;
    }
    if (app.applicant_type === "INDIVIDUAL" && input.tin === "") {
      tinEnc = null;
      tinL4 = null;
    }
    if (data.rbeId && app.initiator_role === "RM") {
      const ok = await holdsRole(tx, data.rbeId, "RBE");
      if (!ok) errors.rbeId = "Select an active Regional Business Executive.";
    }
    if (app.initiator_role !== "RM") data.rbeId = null;

    let directorRows: { full_name: string; bvn_enc: string; bvn_last4: string }[] | null = null;
    if (input.directors && app.applicant_type === "LIMITED") {
      const existing = (await tx.query("SELECT * FROM application_directors WHERE version_id = $1", [v.id])).rows;
      directorRows = [];
      input.directors.forEach((d, idx) => {
        const name = (d.fullName ?? "").trim();
        const bvn = (d.bvn ?? "").replace(/\s/g, "");
        if (!name && !bvn) return;
        if (!name) errors[`directors.${idx}.fullName`] = "Director name is required.";
        if (bvn) {
          if (!BVN_RE.test(bvn)) errors[`directors.${idx}.bvn`] = "Director BVN must be 11 digits.";
          else directorRows!.push({ full_name: name, bvn_enc: encryptField(bvn), bvn_last4: last4(bvn) });
        } else {
          const ex = existing.find((e: { id: string }) => e.id === d.id);
          if (ex) directorRows!.push({ full_name: name, bvn_enc: ex.bvn_enc, bvn_last4: ex.bvn_last4 });
          else errors[`directors.${idx}.bvn`] = "Director BVN is required.";
        }
      });
    }
    if (Object.keys(errors).length) throw invalid("Some fields are not valid.", errors);

    await tx.query(
      `UPDATE application_versions SET data=$2, bvn_enc=$3, bvn_last4=$4, tin_enc=$5, tin_last4=$6, requested_amount_kobo=$7 WHERE id=$1`,
      [v.id, JSON.stringify(data), bvnEnc, bvnL4, tinEnc, tinL4, data.requestedAmountKobo],
    );
    if (directorRows) {
      await tx.query("DELETE FROM application_directors WHERE version_id = $1", [v.id]);
      for (const [i, d] of directorRows.entries()) {
        await tx.query(`INSERT INTO application_directors (version_id, position, full_name, bvn_enc, bvn_last4) VALUES ($1,$2,$3,$4,$5)`, [v.id, i + 1, d.full_name, d.bvn_enc, d.bvn_last4]);
      }
    }
    if (app.stage === "DRAFT") {
      app.customer_name = displayCustomerName(app.applicant_type, data);
      app.requested_amount_kobo = data.requestedAmountKobo;
      app.selected_rbe_id = data.rbeId;
    }
    await persistApp(tx, app, ctx.now);
    await audit(tx, ctx, {
      action: "DRAFT_SAVED",
      actorRole: app.initiator_role,
      applicationId: app.id,
      stage: app.stage,
      details: { versionNo: v.version_no, bvnChanged: !!input.bvn, tinChanged: !!input.tin, directorCount: directorRows?.length ?? null },
    });
    return { versionId: v.id };
  });
}

/** Validate the working (or current) version for submission and finalise it. */
async function finaliseVersionForSubmission(tx: Tx, ctx: Ctx, app: AppRow): Promise<{ material: boolean; version: VersionRow }> {
  const working = await workingVersion(tx, app.id);
  const version = working ?? (await tx.query<VersionRow>("SELECT * FROM application_versions WHERE id = $1", [app.current_version_id])).rows[0];
  const directors = (await tx.query("SELECT * FROM application_directors WHERE version_id = $1 ORDER BY position", [version.id])).rows;
  const docs = await currentCleanDocuments(tx, app.id);
  // Non-DBC RMs do not choose an RBE: the request goes to the RBE the Super Admin assigned (no bypass).
  if (app.initiator_role === "RM") {
    const assigned = app.routing_segment === "NON_DBC" ? app.selected_rbe_id : app.routing_segment ? null : (await resolveRouting(tx, app.initiator_id, "RM")).rbeId;
    if (assigned && version.data.rbeId !== assigned) {
      version.data = { ...version.data, rbeId: assigned };
      await tx.query("UPDATE application_versions SET data = $2 WHERE id = $1", [version.id, JSON.stringify(version.data)]);
    }
  }
  const errors = validateForSubmission({
    type: app.applicant_type,
    initiatorRole: app.initiator_role,
    data: version.data,
    hasBvn: !!version.bvn_enc,
    hasTin: !!version.tin_enc,
    directors: directors.map((d: { full_name: string; bvn_enc: string }) => ({ fullName: d.full_name, hasBvn: !!d.bvn_enc })),
    currentDocumentCategories: [...new Set(docs.map((d) => d.category))],
    now: ctx.now,
    maxTenorMonths: Math.min(6, (await pricingSettingsAt(tx, ctx.now)).maxTenorMonths),
  });
  if (overPlatformMax(version.data.requestedAmountKobo)) errors.requestedAmountKobo = PLATFORM_MAX_MESSAGE;
  if (version.data.requestedAmountKobo !== null && !errors.requestedAmountKobo) {
    try {
      routeForAmount(version.data.requestedAmountKobo);
    } catch (e) {
      if (e instanceof DomainError) errors.requestedAmountKobo = e.fields?.requestedAmountKobo ?? e.message;
    }
  }
  if (app.initiator_role === "RM" && version.data.rbeId) {
    if (!(await holdsRole(tx, version.data.rbeId, "RBE")) || version.data.rbeId === app.initiator_id) errors.rbeId = "Select an active Regional Business Executive.";
  }
  if (Object.keys(errors).length) throw invalid("The request is incomplete. Fix the highlighted items and submit again.", errors);

  const digest = materialDigest({
    type: app.applicant_type,
    data: version.data,
    bvnPlain: version.bvn_enc ? decryptField(version.bvn_enc) : null,
    tinPlain: version.tin_enc ? decryptField(version.tin_enc) : null,
    directors: directors.map((d: { full_name: string; bvn_enc: string }) => ({ fullName: d.full_name, bvnPlain: decryptField(d.bvn_enc) })),
  });
  let material = false;
  if (working) {
    if (app.current_version_id) {
      const prev = (await tx.query<{ material_digest: string }>("SELECT material_digest FROM application_versions WHERE id = $1", [app.current_version_id])).rows[0];
      material = prev.material_digest !== digest;
    }
    await tx.query("UPDATE application_versions SET submitted_at = $2, material_digest = $3 WHERE id = $1", [working.id, ctx.now, digest]);
    app.current_version_id = working.id;
  }
  app.customer_name = displayCustomerName(app.applicant_type, version.data);
  app.requested_amount_kobo = version.data.requestedAmountKobo;
  app.selected_rbe_id = app.initiator_role === "RM" ? version.data.rbeId : null;

  // Customer record (per-customer audit trail): link repeat customers by identity hash.
  const identity =
    app.applicant_type === "LIMITED"
      ? `RC:${version.data.registrationNumber.toUpperCase()}`
      : version.bvn_enc
        ? `BVN:${decryptField(version.bvn_enc)}`
        : null;
  const identityHash = identity ? hmac(identity) : null;
  const cust = await tx.query<{ id: string }>(
    `INSERT INTO customers (applicant_type, display_name, identity_hash, created_at, updated_at) VALUES ($1,$2,$3,$4,$4)
     ON CONFLICT (identity_hash) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = EXCLUDED.updated_at RETURNING id`,
    [app.applicant_type, app.customer_name, identityHash, ctx.now],
  );
  app.customer_id = cust.rows[0].id;
  return { material, version: working ?? version };
}

/** Initiator submits a draft for business endorsement. */
export async function submitApplication(ctx: Ctx, appId: string, idempotencyKey: string): Promise<ActionResult> {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  return withTx(async (tx) =>
    idempotent(tx, ctx, idempotencyKey, "SUBMIT", appId, async () => {
      const app = await lockApp(tx, appId);
      if (app.initiator_id !== actor.staffId) throw forbidden("Only the initiator can submit this request.");
      if (app.stage !== "DRAFT") throw conflict("This request has already been submitted.");
      if (!(await holdsRole(tx, actor.staffId, app.initiator_role))) throw forbidden("Your initiator role is no longer active.");
      // Booking attribution is refreshed from the staff directory and frozen at submission.
      const typed = (await tx.query<{ dao: string | null; branch: string | null }>("SELECT data->>'daoCode' AS dao, data->>'branchCode' AS branch FROM application_versions WHERE application_id = $1 ORDER BY version_no DESC LIMIT 1", [app.id])).rows[0];
      await freezeOriginator(tx, ctx, app as unknown as Parameters<typeof freezeOriginator>[2], { dao: typed?.dao || null, branch: typed?.branch || null });
      if (app.workflow === "RETAIL") return submitRetail(tx, ctx, app);
      await finaliseVersionForSubmission(tx, ctx, app);
      // Follow the initiator's current state/team so a draft created before a role move is routed correctly.
      await refreshInitiatorScope(tx, app);
      await pinRouting(tx, app);
      await recordRequestLedger(tx, app, ctx.now);
      (app as { submitted_at: Date | null }).submitted_at = ctx.now;
      await tx.query("UPDATE applications SET submitted_at = $2 WHERE id = $1", [app.id, ctx.now]);
      const wf = await pinWorkflow(tx, app, ctx.now);
      await audit(tx, ctx, { action: "REQUEST_SUBMITTED", actorRole: app.initiator_role, applicationId: app.id, customerId: app.customer_id, stage: "DRAFT", details: { versionId: app.current_version_id, workflowVersion: wf.version, workflowVersionId: wf.id } });
      // The approval route configured for WakeelBoost (pinned above). A Merchant Officer Lead's request goes to
      // their Head; a Head's request skips their own stage (never back to the originator for self-review).
      const msg = await advance(tx, ctx, app, null);
      await persistApp(tx, app, ctx.now);
      return { applicationId: app.id, stage: app.stage, message: `Request submitted. ${msg}` };
    }),
  );
}

// ------------------------------------------------------------------ task actions

export type RepaymentMethod = "MONTHLY" | "QUARTERLY" | "WEEKLY";

export interface BookingDetailsInput {
  branchName: string;
  branchCode: string;
  rmName: string;
  daoCode: string;
  disbursementLedgerAccount: string;
  ledgerAccountNumber: string;
  repaymentMethod: RepaymentMethod;
}

export interface BookingInput extends BookingDetailsInput {
  amountKobo: number;
  disbursedOn: string; // YYYY-MM-DD
  transactionRef: string;
  schedule: { dueDate: string; amountKobo: number }[];
}

export interface TaskActionInput {
  taskId: string;
  action: TaskAction;
  reason?: string | null;
  idempotencyKey: string;
  expectedLockVersion?: number | null;
  invoiceLogged?: boolean;
  invoiceDialogConfirmed?: boolean;
  /** Required when the assessment's Total DSR exceeds the threshold (first credit review approval). */
  dsrExceptionJustification?: string | null;
  crmsLogged?: boolean;
  booking?: BookingInput;
  /** Retail: Team Lead management visit comments (mandatory where the product/profile requires a visit). */
  visitComments?: string | null;
  /** Retail: reviewer confirms a photograph shows the responsible RM with the business (visual confirmation by a person). */
  rmPhotoConfirmed?: boolean;
  /** Retail: facility booking details (no payment is implied). */
  facilityBooking?: (BookingDetailsInput & { bookingRef: string; principalKobo: number; firstDueDate: string }) | null;
  /** Retail: offer/contract sequence steps confirmed with evidence. */
  contractStepsConfirmed?: boolean;
  /** Approval verification checklist acknowledgement (required for positive approval decisions). */
  verification?: VerificationInput | null;
  /** Retail credit approver: the lower amount proposed (PROPOSE_AMOUNT). */
  proposedAmountKobo?: number | null;
  /**
   * Two-level disbursement (retail): what the Disbursement Officer did in the bank's systems. ARAF never executes
   * the transaction; it records the Core Banking references and evidence.
   */
  disbursement?: { dealNumber?: string; initiationRef?: string; ledgerAccount?: string; amountKobo?: number; transactionRef?: string; valueDate?: string; remarks?: string } | null;
  /** Retail initiator: what was changed when resubmitting a returned request. */
  reworkNote?: string | null;
}

export async function performTaskAction(ctx: Ctx, input: TaskActionInput): Promise<ActionResult> {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  if (!uuidRe.test(input.taskId ?? "")) throw invalid("This task is no longer available. Reload the request and try again.");
  try {
    const result = await withTx(async (tx) => {
      const t0 = (await tx.query<TaskRow>("SELECT * FROM tasks WHERE id = $1", [input.taskId])).rows[0];
      if (!t0) throw notFound("Task not found.");
      return idempotent(tx, ctx, input.idempotencyKey, `TASK:${input.action}`, t0.application_id, async () => {
        const app = await lockApp(tx, t0.application_id);
        const task = (await tx.query<TaskRow>("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [input.taskId])).rows[0];
        if (task.status !== "OPEN") throw conflict("This task has already been actioned and is no longer in your queue.");
        if (task.assignee_id !== actor.staffId) throw forbidden("This task is not assigned to you.");
        if (!(await holdsRole(tx, actor.staffId, task.assignee_role))) throw forbidden("Your role assignment for this task is no longer active.");
        if (input.expectedLockVersion != null && input.expectedLockVersion !== app.lock_version) {
          throw conflict("This request changed since you opened it. Reload to see the latest version.");
        }
        if (app.suspended_at) throw gate(`This request is suspended (${app.suspension_reason ?? "no reason recorded"}). Actions are paused until it is resumed.`);
        if (!allowedActions(task.stage, app.route, app.workflow).includes(input.action)) {
          throw invalid(`"${input.action}" is not available at ${STAGE_LABELS[task.stage]}.`);
        }
        const reason = (input.reason ?? "").trim() || null;
        if (REASON_REQUIRED.includes(input.action) && (!reason || reason.length < 3)) {
          throw invalid("A reason is required for this action.", { reason: "Enter a reason." });
        }
        if (task.assignee_role === "CX_CREDIT_REVIEWER" && input.action === "APPROVE" && (!reason || reason.length < 10)) {
          throw invalid("Add your CX review comment (at least 10 characters). It is shown to the approvers who follow.", { reason: "CX review comment required." });
        }
        if ((app.workflow === "RETAIL" || task.stage === "CX_CREDIT_REVIEW") && COMMENT_REQUIRED_STAGES.includes(task.stage) && (!reason || reason.length < 10)) {
          throw invalid("Record your recommendation or decision with supporting comments (at least 10 characters).", { reason: "Comments are required." });
        }
        ctx.actor = { ...actor, activeRole: task.assignee_role };
        const subject = { kind: "APPLICATION" as const, id: app.id, ref: app.ref, lockVersion: app.lock_version, versionId: task.version_id, stage: task.stage, action: input.action, role: task.assignee_role, policy: app.approval_policy ?? null, workflow: app.workflow, taskId: task.id };
        const checklist = checkVerification(subject, input.verification);
        if (app.workflow === "RETAIL") {
          await requireExceptionAck(tx, app, task);
          await requireExceptionConcurrence(tx, app, task, input.action);
          await (await import("./intelligence-review")).requireIntelligenceAnswers(tx, app, input.action);
        }
        // A CAD hold blocks moving the request forward at disbursement (returns and corrections stay available).
        if (["DISBURSEMENT_CHECK", "DISBURSEMENT_BOOKING"].includes(task.stage) && ["OKAY", "DISBURSED", "PROCEED", "APPROVE"].includes(input.action)) {
          const hold = await activeHold(tx, app.id);
          if (hold) throw gate(`On hold: ${hold.reason}. Release the hold first.`);
        }
        const reworkNote = (input.reworkNote ?? "").trim();
        if (reworkNote && app.workflow === "RETAIL" && task.stage === "INITIATOR_CORRECTION" && app.active_correction_id) {
          await tx.query("UPDATE corrections SET rework_note = $2, rework_note_at = $3 WHERE id = $1 AND resolved_at IS NULL", [app.active_correction_id, reworkNote.slice(0, 4000), ctx.now]);
        }
        const message = await dispatch(tx, ctx, app, task, input, reason);
        await persistApp(tx, app, ctx.now);
        if (checklist) await recordVerification(tx, ctx, subject, checklist, app.stage);
        await audit(tx, ctx, {
          action: `TASK_${input.action}`,
          actorRole: task.assignee_role,
          applicationId: app.id,
          stage: task.stage,
          reason,
          assignmentFrom: actor.staffId,
          details: { taskId: task.id, nextStage: app.stage, versionId: task.version_id },
        });
        return { applicationId: app.id, stage: app.stage, message };
      });
    });
    // Closing documents (offer, GSI, Remita) are prepared after the approval commits; the worker retries.
    // (Not in automated tests, which call these explicitly so nothing runs after a test has finished.)
    if (result.stage === "OFFER_PREPARATION" && !result.replayed && process.env.APP_ENV !== "test") {
      void generateClosingDocuments(result.applicationId, ctx.now).catch((e) => console.error("[closing-docs]", e));
      void import("./invoice-confirmation").then((m) => m.dispatchForApplication(result.applicationId, ctx.now)).catch((e) => console.error("[invoice-confirmation]", e));
    }
    return result;
  } catch (e) {
    if (e instanceof DomainError && (e.code === "FORBIDDEN" || e.code === "GATE")) {
      await auditOutsideTx(ctx, { action: `TASK_${input.action}`, outcome: e.code === "FORBIDDEN" ? "DENIED" : "FAILURE", reason: e.message, details: { taskId: input.taskId } });
    }
    throw e;
  }
}

async function dispatch(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, input: TaskActionInput, reason: string | null): Promise<string> {
  const a = input.action;
  if (app.workflow === "RETAIL") {
    const handled = await retailDispatch(tx, ctx, app, task, input, reason);
    if (handled !== null) return handled;
  }
  if (a === "REJECT") return reject(tx, ctx, app, task, reason!);

  switch (task.stage) {
    case "BUSINESS_ENDORSEMENT": {
      if (a === "RETURN") return returnToInitiator(tx, ctx, app, task, reason!);
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      app.endorser_id = ctx.actor!.staffId;
      return `${app.routing_segment === "NON_DBC" ? "Approved by the RBE." : "Endorsed."} ${await advance(tx, ctx, app, "BUSINESS_ENDORSEMENT")}`;
    }
    case "CX_CREDIT_REVIEW": {
      if (a === "RETURN") return returnToInitiator(tx, ctx, app, task, reason!);
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      await setCxReviewer(tx, app, ctx.actor!.staffId);
      return `CX credit review recommended. ${await advance(tx, ctx, app, "CX_CREDIT_REVIEW")}`;
    }
    case "MO_HEAD_REVIEW": {
      if (a === "RETURN") return returnToInitiator(tx, ctx, app, task, reason!);
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      app.mo_head_id = ctx.actor!.staffId;
      return `Endorsed by the Merchant Officer Head. ${await advance(tx, ctx, app, "MO_HEAD_REVIEW")}`;
    }
    case "FIRST_CREDIT_REVIEW": {
      if (a === "RETURN") return returnToInitiator(tx, ctx, app, task, reason!);
      // Server-side gates: three credit reports, valid assessment, invoice logged + dialog acknowledged.
      const docs = await currentCleanDocuments(tx, app.id);
      const reports = docs.filter((d) => d.category === "CREDIT_REPORT");
      if (reports.length < 3) throw gate(`Upload three credit reports before approval (currently ${reports.length}).`);
      const assessment = await latestAssessment(tx, app.id);
      if (!assessment || assessment.version_id !== app.current_version_id) throw gate("Complete the APR calculation with DSR for the current version before approval.");
      const calc = findCalculator(`${assessment.calculator_id}@${assessment.calculator_version}`);
      if (!calc || !calculatorUsableForApproval(calc) || (config.isProduction && !assessment.production_validated)) {
        throw gate("Credit approval is blocked: the bank's APR workbook rules are not configured and validated for production.");
      }
      if (calc.usesPricingSettings) {
        const current = await pricingSettingsAt(tx, ctx.now);
        const used = (assessment.outputs as { pricing?: { settings?: { id: string; version: number } } }).pricing?.settings;
        if (!used || used.id !== current.id) {
          throw gate(`WakeelBoost pricing settings changed since this assessment (v${used?.version ?? "?"} → v${current.version}). Recalculate the assessment under the current settings before approval.`);
        }
      }
      // DSR must be within the 10% threshold, unless the reviewer records a justification backed by evidence
      // (e.g. a second bank statement uploaded as "DSR exception evidence").
      let dsrException: string | null = null;
      if ((assessment as { threshold_result?: string | null }).threshold_result === "EXCEEDS_THRESHOLD") {
        const justification = (input.dsrExceptionJustification ?? "").trim();
        if (justification.length < 10) {
          throw gate("Total DSR exceeds the 10% turnover threshold. Approval needs a written justification (at least 10 characters) supported by evidence, or recalculate within the threshold.");
        }
        const evidence = docs.filter((d) => d.category === "DSR_EXCEPTION_EVIDENCE");
        if (!evidence.length) throw gate('Total DSR exceeds the 10% threshold. Upload the supporting evidence (for example a second bank statement) as "DSR exception evidence" before approving.');
        dsrException = justification;
      }
      if (!input.invoiceLogged) throw gate('Confirm "Logged invoice on invoice portal" before approval.');
      if (!input.invoiceDialogConfirmed) throw gate('Confirm the "Do not forget to log invoice" reminder before approval.');
      await recordDecision(tx, ctx, app, task, a, dsrException ? `DSR exception: ${dsrException}` : reason, assessment.id);
      await completeTask(tx, ctx, task, a, {
        invoiceLogged: true,
        invoiceDialogConfirmed: true,
        attestedAt: ctx.now.toISOString(),
        assessmentId: assessment.id,
        ...(dsrException ? { dsrException: { justification: dsrException, evidenceDocumentIds: docs.filter((d) => d.category === "DSR_EXCEPTION_EVIDENCE").map((d) => d.id) } } : {}),
      });
      if (dsrException) {
        await audit(tx, ctx, {
          action: "DSR_EXCEPTION_APPROVED",
          actorRole: task.assignee_role,
          applicationId: app.id,
          stage: task.stage,
          reason: dsrException,
          details: { assessmentId: assessment.id, totalDsr: assessment.dsr_percent, evidence: docs.filter((d) => d.category === "DSR_EXCEPTION_EVIDENCE").map((d) => ({ id: d.id, version: d.version_no })) },
        });
      }
      return `Approved. ${await advance(tx, ctx, app, "FIRST_CREDIT_REVIEW")}`;
    }
    case "SECOND_CREDIT_REVIEW":
    case "UNIT_HEAD_REVIEW":
    case "DIVISIONAL_HEAD_REVIEW": {
      if (a === "RETURN") return returnToInitiator(tx, ctx, app, task, reason!);
      const assessment = await latestAssessment(tx, app.id);
      await recordDecision(tx, ctx, app, task, a, reason, assessment?.id ?? null);
      await completeTask(tx, ctx, task, a);
      return `Approved. ${await advance(tx, ctx, app, task.stage as Stage)}`;
    }
    case "CREDIT_CORRECTION": {
      if (a === "REQUEST_INITIATOR") return returnToInitiator(tx, ctx, app, task, reason!);
      const corr = await activeCorrection(tx, app, "CREDIT_CORRECTION");
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      const assessment = await latestAssessment(tx, app.id);
      const reports = (await currentCleanDocuments(tx, app.id)).filter((d) => d.category === "CREDIT_REPORT").map((d) => d.id).sort();
      const reassessed = (assessment?.id ?? null) !== corr.baseline_assessment_id || JSON.stringify(reports) !== JSON.stringify([...(corr.baseline_reports ?? [])].sort());
      if (reassessed) {
        await invalidateCreditApprovals(tx, ctx, app, "Credit assessment or credit reports changed during correction");
        await resolveAllCorrections(tx, ctx, app, "REASSESSED");
        const chosen = await chooseAssignee(tx, app, "FIRST_CREDIT_REVIEW", { preferred: ctx.actor!.staffId });
        await moveTo(tx, ctx, app, "FIRST_CREDIT_REVIEW", chosen, "Re-review after reassessment");
        return "Underwriting changed: returned to first credit review for fresh approval.";
      }
      await resolveCorrection(tx, ctx, corr.id, "RESUBMITTED");
      app.active_correction_id = corr.parent_id;
      const chosen = await chooseAssignee(tx, app, corr.from_stage, { preferred: corr.from_assignee_id, requirePreferred: corr.from_stage === "SECOND_CREDIT_REVIEW" });
      await moveTo(tx, ctx, app, corr.from_stage, chosen, "Returned after correction");
      return `Correction resolved. Returned to ${STAGE_LABELS[corr.from_stage]}.`;
    }
    case "INITIATOR_CORRECTION":
      return resubmitByInitiator(tx, ctx, app, task);
    case "OFFER_PREPARATION": {
      const missing = await missingRequired(tx, app);
      if (missing.length) throw gate(`The offer pack is incomplete. Missing: ${missing.join(", ")}.`);
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      if (app.active_correction_id) {
        await resolveCorrection(tx, ctx, app.active_correction_id, "RESUBMITTED");
        app.active_correction_id = null;
      }
      const co3Pref = app.pack_co3_id ?? (await involvedCo3(tx, app));
      const chosen = await chooseAssignee(tx, app, "CO3_PACK_REVIEW", { preferred: co3Pref });
      app.pack_co3_id = chosen.staffId;
      await moveTo(tx, ctx, app, "CO3_PACK_REVIEW", chosen);
      return "Offer pack submitted to Credit Officer 3.";
    }
    case "CO3_PACK_REVIEW": {
      if (a === "RETURN") {
        await createCorrection(tx, ctx, app, task, "OFFER_PREPARATION", reason!, null);
        await recordDecision(tx, ctx, app, task, a, reason);
        await completeTask(tx, ctx, task, a);
        const chosen = await chooseAssignee(tx, app, "OFFER_PREPARATION");
        await moveTo(tx, ctx, app, "OFFER_PREPARATION", chosen, reason ?? undefined);
        return "Pack returned to the initiator for correction.";
      }
      const evidence = (await currentCleanDocuments(tx, app.id)).filter((d) => d.category === "INSURANCE_EVIDENCE" && d.uploaded_role === "CREDIT_OFFICER_3");
      if (!evidence.length) throw gate("Upload separate evidence of insurance before forwarding the pack.");
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      // Retail requests reaching Disbursement Officer 1 from now on follow the two-level disbursement.
      await adoptTwoLevel(tx, app);
      // Two-level: the Pre-disbursement Officer confirms the invoice and logs CRMS before Disbursement Officer 1.
      if (app.disbursement_flow === "TWO_LEVEL") return enterPreDisbursement(tx, ctx, app);
      const chosen = await chooseAssignee(tx, app, "DISBURSEMENT_CHECK", { preferred: app.do1_id });
      app.do1_id = chosen.staffId;
      await moveTo(tx, ctx, app, "DISBURSEMENT_CHECK", chosen);
      return "Pack forwarded to Disbursement Officer 1.";
    }
    case "DISBURSEMENT_CHECK": {
      if (a === "SEND_FOR_CORRECTION") {
        await createCorrection(tx, ctx, app, task, "DISBURSEMENT_CORRECTION", reason!, null);
        await recordDecision(tx, ctx, app, task, a, reason);
        await completeTask(tx, ctx, task, a);
        const chosen = await chooseAssignee(tx, app, "DISBURSEMENT_CORRECTION", { preferred: app.pack_co3_id });
        app.pack_co3_id = chosen.staffId ?? app.pack_co3_id;
        await moveTo(tx, ctx, app, "DISBURSEMENT_CORRECTION", chosen, reason ?? undefined);
        return "Sent back to Credit Officer 3 for correction.";
      }
      // Evidence that the CRMS code was logged, as for retail (Dec 2026).
      if (!(await currentCleanDocuments(tx, app.id)).some((d) => d.category === "CRMS_EVIDENCE")) throw gate("Upload the evidence that the CRMS code was logged before selecting Okay.");
      if (!input.crmsLogged) throw gate('Toggle "Logged CRMS" before selecting Okay.');
      const blockers = await disbursementBlockers(tx, app);
      if (blockers.length) throw gate(`Not ready for disbursement. ${blockers.join(" ")}`);
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a, { crmsLogged: true, attestedAt: ctx.now.toISOString() });
      const chosen = await chooseAssignee(tx, app, "DISBURSEMENT_BOOKING", { preferred: app.do2_id });
      app.do2_id = chosen.staffId;
      await moveTo(tx, ctx, app, "DISBURSEMENT_BOOKING", chosen);
      return "Documents checked. Sent to Disbursement Officer 2.";
    }
    case "DISBURSEMENT_CORRECTION": {
      if (app.active_correction_id) {
        await resolveCorrection(tx, ctx, app.active_correction_id, "RESUBMITTED");
        app.active_correction_id = null;
      }
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      const chosen = await chooseAssignee(tx, app, "DISBURSEMENT_CHECK", { preferred: app.do1_id, requirePreferred: true });
      await moveTo(tx, ctx, app, "DISBURSEMENT_CHECK", chosen);
      return "Correction resolved. Resubmitted to Disbursement Officer 1.";
    }
    case "DISBURSEMENT_BOOKING":
      return book(tx, ctx, app, task, input.booking);
    case "COMPLETION":
      return completeProcess(tx, ctx, app, task);
    case "VENDOR_CONFIRMATION": {
      const st = (await tx.query("SELECT process_completed_at FROM applications WHERE id = $1", [app.id])).rows[0];
      if (!st.process_completed_at) throw gate("Credit Officer 3 must complete the process first.");
      if (!(await hasAcquisitionEvidence(tx, app.id))) throw gate(ACQUISITION_EVIDENCE_MESSAGE);
      await recordDecision(tx, ctx, app, task, a, reason);
      await completeTask(tx, ctx, task, a);
      await tx.query(
        `UPDATE applications SET vendor_confirmed_at=$2, vendor_confirmed_by=$3, repayment_prompts_active_at=$2, closed_at=$2, retention_until=$4 WHERE id=$1`,
        [app.id, ctx.now, ctx.actor!.staffId, retentionDate(ctx.now)],
      );
      app.status = "CLOSED";
      await moveTo(tx, ctx, app, "CLOSED", null);
      await audit(tx, ctx, { action: "REPAYMENT_PROMPTS_ACTIVATED", applicationId: app.id, stage: "CLOSED" });
      return "Vendor payment confirmed. The request is closed and repayment prompts are active.";
    }
    default:
      throw invalid("No action is available at this stage.");
  }
}

async function involvedCo3(tx: Tx, app: AppRow): Promise<string | null> {
  for (const id of [app.first_reviewer_id, app.second_reviewer_id]) {
    if (id && (await holdsRole(tx, id, "CREDIT_OFFICER_3"))) return id;
  }
  return null;
}

export async function reject(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, reason: string): Promise<string> {
  await recordDecision(tx, ctx, app, task, "REJECT", reason);
  await completeTask(tx, ctx, task, "REJECT");
  await resolveAllCorrections(tx, ctx, app, "CASE_REJECTED");
  await tx.query("UPDATE applications SET rejected_at=$2, retention_until=$3 WHERE id=$1", [app.id, ctx.now, retentionDate(ctx.now)]);
  await moveTo(tx, ctx, app, "REJECTED", null);
  const email = await staffEmail(tx, app.initiator_id);
  if (email) {
    await enqueueEmail(tx, ctx.now, {
      kind: "REJECTION",
      dedupeKey: `reject:${app.id}`,
      applicationId: app.id,
      to: [email],
      subject: `${PLATFORM_NAME} ${app.ref}: request ${app.workflow === "RETAIL" ? "declined" : "rejected"}`,
      text: simpleEmail([
        `Request ${app.ref} (${app.customer_name}${app.product_label ? `, ${app.product_label}` : ""}) was ${app.workflow === "RETAIL" ? "declined" : "rejected"} at ${STAGE_LABELS[task.stage]}.`,
        `Reason: ${reason}`,
        `Decision time: ${formatLagos(ctx.now)}`,
        "",
        `View the request: ${caseLink(app.id)}`,
      ]),
    });
  }
  return app.workflow === "RETAIL" ? "Request declined. The initiator has been notified." : "Request rejected. The initiator has been notified.";
}

export interface CorrectionRow {
  id: string;
  parent_id: string | null;
  from_stage: Stage;
  from_assignee_id: string | null;
  to_stage: Stage;
  baseline_assessment_id: string | null;
  baseline_reports: string[];
}

export async function createCorrection(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, toStage: Stage, reason: string, parentId: string | null, recipientId: string | null = null) {
  const assessment = app.workflow === "RETAIL"
    ? (await tx.query<{ id: string }>("SELECT id FROM retail_assessments WHERE application_id = $1 AND kind = 'FINAL' AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1", [app.id])).rows[0] ?? null
    : await latestAssessment(tx, app.id);
  const reports = (await currentCleanDocuments(tx, app.id)).filter((d) => d.category === "CREDIT_REPORT").map((d) => d.id).sort();
  const r = await tx.query<{ id: string }>(
    `INSERT INTO corrections (application_id, parent_id, from_stage, from_assignee_id, from_role, to_stage, reason, requested_by,
       baseline_version_id, baseline_assessment_id, baseline_reports, created_at, recipient_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [app.id, parentId, task.stage, ctx.actor!.staffId, task.assignee_role, toStage, reason, ctx.actor!.staffId, app.current_version_id, assessment?.id ?? null, JSON.stringify(reports), ctx.now, recipientId],
  );
  app.active_correction_id = r.rows[0].id;
  // A correction restarts the review chain: a reviewer's earlier "do not concur" must not block it after rework.
  await reopenReviewerAcknowledgements(tx, ctx, app.id);
  await audit(tx, ctx, { action: "CORRECTION_REQUESTED", applicationId: app.id, stage: task.stage, reason, details: { correctionId: r.rows[0].id, toStage } });
  // Every return for correction tells the initiator once, whichever officer it is routed to.
  await notifyInitiatorCorrection(tx, ctx, app, task.stage, r.rows[0].id, reason);
  return r.rows[0].id;
}

export async function activeCorrection(tx: Tx, app: AppRow, toStage: Stage): Promise<CorrectionRow> {
  if (!app.active_correction_id) throw conflict("No open correction was found for this request.");
  const c = (await tx.query<CorrectionRow>("SELECT * FROM corrections WHERE id = $1", [app.active_correction_id])).rows[0];
  if (!c || c.to_stage !== toStage) throw conflict("The open correction does not match this stage.");
  return c;
}

export async function resolveCorrection(tx: Tx, ctx: Ctx, id: string, resolution: string) {
  await tx.query("UPDATE corrections SET resolved_at=$2, resolution=$3 WHERE id=$1 AND resolved_at IS NULL", [id, ctx.now, resolution]);
}
export async function resolveAllCorrections(tx: Tx, ctx: Ctx, app: AppRow, resolution: string) {
  await tx.query("UPDATE corrections SET resolved_at=$2, resolution=$3 WHERE application_id=$1 AND resolved_at IS NULL", [app.id, ctx.now, resolution]);
  app.active_correction_id = null;
}

/** Return to the initiator: from business endorsement, first credit review or (via the first reviewer) a later credit stage. */
/** Record the CX credit reviewer on the request (separation of duties and attribution). */
export async function setCxReviewer(tx: Tx, app: AppRow, staffId: string | null) {
  app.cx_reviewer_id = staffId;
  await tx.query("UPDATE applications SET cx_reviewer_id = $2 WHERE id = $1", [app.id, staffId]);
}

// ------------------------------------------------------------------ configurable approval route

/** The approval route this request follows (its pinned workflow version, with the routing rules applied). */
export async function approvalRoute(tx: Tx, app: AppRow, now: Date): Promise<ResolvedRoute> {
  if (app.workflow === "RETAIL") return retailRoute(tx, app, now);
  const def = await definitionForApp(tx, app);
  return routeFor(def, {
    amountKobo: Number(app.requested_amount_kobo),
    initiatorRole: app.initiator_role,
    segment: app.routing_segment === "NON_DBC" ? "NON_DBC" : app.routing_segment === "DBC" ? "DBC" : null,
  });
}

/**
 * Move a request from `from` (null: just submitted) to the next stage on its configured approval route, or to
 * offer preparation when no approval stage remains. Stages passed over by a routing rule (nobody approves their
 * own request) are recorded. Returns the outcome message.
 */
export async function advance(tx: Tx, ctx: Ctx, app: AppRow, from: Stage | null, note?: string): Promise<string> {
  const route = await approvalRoute(tx, app, ctx.now);
  const next = nextStage(route, from);
  const lo = from ? route.all.indexOf(from as ApprovalStage) : -1;
  const hi = next ? route.all.indexOf(next) : route.all.length;
  for (const s of route.skipped) {
    const at = route.all.indexOf(s.stage);
    if (at > lo && at < hi) await audit(tx, ctx, { action: "ROUTING_RULE_APPLIED", applicationId: app.id, stage: s.stage, reason: ROUTING_RULES[s.rule], details: { rule: s.rule, skippedStage: s.stage, route: route.key, policy: app.approval_policy ?? null, initiatorRole: app.initiator_role } });
  }
  if (!next) {
    if (!route.stages.some((s) => ["FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "CX_CREDIT_REVIEW"].includes(s)))
      await audit(tx, ctx, { action: "NO_CREDIT_REVIEW_ON_ROUTE", applicationId: app.id, stage: "OFFER_PREPARATION", details: { route: route.key, note: "The configured route has no credit review: the offer and disbursement use the submitted terms." } });
    const chosen = await chooseAssignee(tx, app, "OFFER_PREPARATION", {});
    await moveTo(tx, ctx, app, "OFFER_PREPARATION", chosen, note);
    return "The initiator has been assigned to prepare the signed offer pack.";
  }
  return enterStage(tx, ctx, app, next as Stage, note);
}

/** Enter one approval stage: choose the approver the stage's own rules require and open the task. */
async function enterStage(tx: Tx, ctx: Ctx, app: AppRow, stage: Stage, note?: string): Promise<string> {
  const queued = (label: string) => `No eligible ${label} is available; the request is in the assignment exception queue.`;
  if (stage === "SECOND_CREDIT_REVIEW") {
    // Credit route by amount, when no first credit review set it (e.g. the CX policy, or a route without one).
    if (!app.route) app.route = (await creditBandForApp(tx, app, Number(app.requested_amount_kobo))).route;
    const chosen = await chooseAssignee(tx, app, "SECOND_CREDIT_REVIEW", { preferred: app.second_reviewer_id, random: true });
    app.second_reviewer_id = chosen.staffId;
    await moveTo(tx, ctx, app, "SECOND_CREDIT_REVIEW", chosen, note);
    return chosen.staffId ? (app.workflow === "RETAIL" ? "Assigned for independent second credit review." : "Assigned for second credit review.") : queued("concurring credit reviewer");
  }
  if (stage === "UNIT_HEAD_REVIEW" || stage === "DIVISIONAL_HEAD_REVIEW") {
    const chosen = await chooseAssignee(tx, app, stage, {});
    await moveTo(tx, ctx, app, stage, chosen, note);
    return chosen.staffId ? `Sent to ${STAGE_LABELS[stage]}.` : queued(stage === "UNIT_HEAD_REVIEW" ? "Unit Head" : "Divisional Head");
  }
  if (app.workflow === "RETAIL") return enterRetailStage(tx, ctx, app, stage, note);
  if (stage === "FIRST_CREDIT_REVIEW") return routeToCredit(tx, ctx, app);
  if (stage === "BUSINESS_ENDORSEMENT") {
    const chosen = await chooseAssignee(tx, app, "BUSINESS_ENDORSEMENT", { preferred: app.initiator_role === "RM" ? app.selected_rbe_id : null, requirePreferred: app.initiator_role === "RM" });
    await moveTo(tx, ctx, app, "BUSINESS_ENDORSEMENT", chosen, note);
    return app.routing_segment === "NON_DBC" ? "Sent to the RBE for approval." : "Sent for business endorsement.";
  }
  if (stage === "CX_CREDIT_REVIEW") {
    const cx = await chooseAssignee(tx, app, "CX_CREDIT_REVIEW", { preferred: app.cx_reviewer_id ?? null });
    await moveTo(tx, ctx, app, "CX_CREDIT_REVIEW", cx, note);
    return cx.staffId ? "Sent to CX credit review." : queued("CX Credit Reviewer");
  }
  if (stage === "MO_HEAD_REVIEW") {
    await moveTo(tx, ctx, app, "MO_HEAD_REVIEW", await chooseAssignee(tx, app, "MO_HEAD_REVIEW"), note);
    return "Sent to the Merchant Officer Head.";
  }
  throw gate(`${STAGE_LABELS[stage] ?? stage} is not available for this product.`);
}

/** WakeelBoost: after business review, route by amount to first credit review. */
async function routeToCredit(tx: Tx, ctx: Ctx, app: AppRow): Promise<string> {
  const route = await creditBandForApp(tx, app, Number(app.requested_amount_kobo));
  if (app.route !== route.route) {
    app.route = route.route;
    app.first_reviewer_id = null;
    app.second_reviewer_id = null;
  }
  const chosen = await chooseAssignee(tx, app, "FIRST_CREDIT_REVIEW", { preferred: app.first_reviewer_id });
  app.first_reviewer_id = chosen.staffId;
  await moveTo(tx, ctx, app, "FIRST_CREDIT_REVIEW", chosen);
  return `Routed to first credit review (Route ${route.route}).`;
}

/**
 * Tell the initiator a request came back for correction. One notification and one email per correction
 * (the dedupe key carries the correction id), so reminders never pile up for the same return.
 */
async function notifyInitiatorCorrection(tx: Tx, ctx: Ctx, app: AppRow, fromStage: Stage, correctionId: string, reason: string) {
  await notify(tx, ctx.now, {
    recipientId: app.initiator_id,
    kind: "CORRECTION_REQUESTED",
    title: `${app.ref}: correction requested`,
    body: `${STAGE_LABELS[fromStage]} returned ${app.ref} for correction. Reason: ${reason}`,
    applicationId: app.id,
    link: `/requests/${app.id}`,
    dedupeKey: `correction:${correctionId}`,
  });
  const email = await staffEmail(tx, app.initiator_id);
  if (email)
    await enqueueEmail(tx, ctx.now, {
      kind: "CORRECTION_REQUESTED",
      dedupeKey: `correction:${correctionId}`,
      applicationId: app.id,
      to: [email],
      subject: `${PLATFORM_NAME} ${app.ref}: correction requested`,
      text: simpleEmail([`${app.ref} was returned for correction at ${STAGE_LABELS[fromStage]}.`, `Reason: ${reason}`, "", `Correct and resubmit: ${caseLink(app.id)}`]),
    });
}

export async function returnToInitiator(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, reason: string): Promise<string> {
  const parent = task.stage === "CREDIT_CORRECTION" ? app.active_correction_id : null;
  await createCorrection(tx, ctx, app, task, "INITIATOR_CORRECTION", reason, parent, app.initiator_id);
  await recordDecision(tx, ctx, app, task, task.stage === "CREDIT_CORRECTION" ? "REQUEST_INITIATOR" : "RETURN", reason);
  await completeTask(tx, ctx, task, task.stage === "CREDIT_CORRECTION" ? "REQUEST_INITIATOR" : "RETURN");
  const chosen = await chooseAssignee(tx, app, "INITIATOR_CORRECTION");
  await moveTo(tx, ctx, app, "INITIATOR_CORRECTION", chosen, reason);
  return "Returned to the initiator for correction.";
}

/** A later credit correction returns to the assigned first credit reviewer. */
export async function creditCorrection(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, reason: string): Promise<string> {
  await createCorrection(tx, ctx, app, task, "CREDIT_CORRECTION", reason, app.active_correction_id, app.first_reviewer_id);
  await recordDecision(tx, ctx, app, task, "RETURN", reason);
  await completeTask(tx, ctx, task, "RETURN");
  const chosen = await chooseAssignee(tx, app, "CREDIT_CORRECTION", { preferred: app.first_reviewer_id, requirePreferred: true });
  await moveTo(tx, ctx, app, "CREDIT_CORRECTION", chosen, reason);
  return "Returned to the first credit reviewer for correction.";
}

/**
 * Divisional Head concurrence recorded through a Facility Bouquet. Same effect as an individual Divisional Head
 * APPROVE (own decision, own task completion, own stage move to offer preparation, own audit) — the caller has
 * already locked the application and task and checked that nothing changed since the bouquet was frozen.
 */
export async function concurAsDivisionalHead(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, reason: string, details: Record<string, unknown>): Promise<string> {
  if (task.stage !== "DIVISIONAL_HEAD_REVIEW" || task.status !== "OPEN") throw conflict(`${app.ref} is no longer awaiting Divisional Head concurrence.`);
  if (app.workflow === "RETAIL") {
    await requireExceptionAck(tx, app, task);
    await requireExceptionConcurrence(tx, app, task, "APPROVE");
    await (await import("./intelligence-review")).requireIntelligenceAnswers(tx, app, "APPROVE");
  }
  const actor = ctx.actor!;
  ctx.actor = { ...actor, activeRole: task.assignee_role };
  try {
    const assessment = await latestAssessment(tx, app.id);
    await recordDecision(tx, ctx, app, task, "APPROVE", reason, assessment?.id ?? null);
    await completeTask(tx, ctx, task, "APPROVE", { bouquet: details });
    await advance(tx, ctx, app, "DIVISIONAL_HEAD_REVIEW");
    await persistApp(tx, app, ctx.now);
    await audit(tx, ctx, {
      action: "TASK_APPROVE",
      actorRole: task.assignee_role,
      applicationId: app.id,
      stage: task.stage,
      reason,
      details: { taskId: task.id, nextStage: app.stage, versionId: task.version_id, bouquet: details },
    });
    return app.stage;
  } finally {
    ctx.actor = actor;
  }
}

export async function invalidateCreditApprovals(tx: Tx, ctx: Ctx, app: AppRow, why: string) {
  const r = await tx.query(
    `UPDATE decisions SET invalidated_at=$2, invalidated_reason=$3
      WHERE application_id=$1 AND invalidated_at IS NULL AND action IN ('APPROVE','PROCEED','RECOMMEND') AND stage = ANY($4::text[])`,
    [app.id, ctx.now, why, CREDIT_APPROVAL_STAGES],
  );
  await audit(tx, ctx, { action: "APPROVALS_INVALIDATED", applicationId: app.id, stage: app.stage, reason: why, details: { count: r.rowCount } });
}

async function resubmitByInitiator(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow): Promise<string> {
  if (app.workflow === "RETAIL") {
    // A return made by a person goes back to that person on resubmission, whatever ARAF Intelligence now finds:
    // it flags its points to them and they decide. Only a return ARAF Intelligence made itself can be returned again.
    const raisedBy = app.active_correction_id ? (await tx.query<{ requested_by: string | null }>("SELECT requested_by FROM corrections WHERE id = $1", [app.active_correction_id])).rows[0] : null;
    const byPerson = !!raisedBy?.requested_by;
    const message = await retailResubmit(tx, ctx, app, task);
    const intel = await (await import("./intelligence-review")).runAutoReview(tx, ctx, app, "RESUBMITTED", { mayReturn: !byPerson });
    return intel ? `${message} ${intel.message}` : message;
  }
  // Follow the initiator's current state/team: a move during the correction must not re-route to the old state.
  await refreshInitiatorScope(tx, app);
  const corr = await activeCorrection(tx, app, "INITIATOR_CORRECTION");
  const prevRoute = app.route;
  const { material } = await finaliseVersionForSubmission(tx, ctx, app);
  await recordDecision(tx, ctx, app, task, "RESUBMIT", null);
  await completeTask(tx, ctx, task, "RESUBMIT", { material });
  await audit(tx, ctx, { action: "REQUEST_RESUBMITTED", applicationId: app.id, stage: task.stage, details: { material, versionId: app.current_version_id } });

  if (corr.from_stage === "BUSINESS_ENDORSEMENT") {
    await resolveCorrection(tx, ctx, corr.id, "RESUBMITTED");
    app.active_correction_id = null;
    const chosen = await chooseAssignee(tx, app, "BUSINESS_ENDORSEMENT", {
      preferred: app.initiator_role === "RM" ? app.selected_rbe_id : corr.from_assignee_id,
      requirePreferred: app.initiator_role === "RM",
    });
    await moveTo(tx, ctx, app, "BUSINESS_ENDORSEMENT", chosen, "Resubmitted after correction");
    return "Resubmitted to business endorsement.";
  }
  if (corr.from_stage === "CX_CREDIT_REVIEW") {
    await resolveCorrection(tx, ctx, corr.id, "RESUBMITTED");
    app.active_correction_id = null;
    // Keep the CX reviewer who raised the correction: mark them before choosing so separation-of-duties
    // does not exclude them from their own correction.
    if (corr.from_assignee_id) await setCxReviewer(tx, app, corr.from_assignee_id);
    const chosen = await chooseAssignee(tx, app, "CX_CREDIT_REVIEW", { preferred: corr.from_assignee_id, requirePreferred: true });
    if (chosen.staffId) await setCxReviewer(tx, app, chosen.staffId);
    await moveTo(tx, ctx, app, "CX_CREDIT_REVIEW", chosen, "Resubmitted after correction");
    return "Resubmitted to CX credit review.";
  }
  if (corr.from_stage === "MO_HEAD_REVIEW") {
    await resolveCorrection(tx, ctx, corr.id, "RESUBMITTED");
    app.active_correction_id = null;
    const chosen = await chooseAssignee(tx, app, "MO_HEAD_REVIEW", { preferred: corr.from_assignee_id });
    await moveTo(tx, ctx, app, "MO_HEAD_REVIEW", chosen, "Resubmitted after correction");
    return "Resubmitted to the Merchant Officer Head.";
  }
  // Resubmission (Dec 2026): always straight back to the person who returned it, whatever changed. A major
  // change is recorded and named on their task; it no longer restarts the credit route.
  if (material) await audit(tx, ctx, { action: "MATERIAL_CHANGE_ON_RESUBMISSION", applicationId: app.id, stage: corr.from_stage, details: { returnedTo: corr.from_assignee_id } });
  void prevRoute;
  await resolveCorrection(tx, ctx, corr.id, "RESUBMITTED");
  app.active_correction_id = corr.parent_id;
  // Mark the returning reviewer as the request's first reviewer before choosing, so separation-of-duties
  // does not exclude them from their own correction (a first-review or credit-correction return).
  if ((corr.from_stage === "FIRST_CREDIT_REVIEW" || corr.from_stage === "CREDIT_CORRECTION") && corr.from_assignee_id) app.first_reviewer_id = corr.from_assignee_id;
  const chosen = await chooseAssignee(tx, app, corr.from_stage, { preferred: corr.from_assignee_id, requirePreferred: true });
  if ((corr.from_stage === "FIRST_CREDIT_REVIEW" || corr.from_stage === "CREDIT_CORRECTION") && chosen.staffId) app.first_reviewer_id = chosen.staffId;
  await moveTo(tx, ctx, app, corr.from_stage, chosen, material ? "Resubmitted after correction (underwriting details changed)" : "Resubmitted after correction");
  return `Resubmitted to ${STAGE_LABELS[corr.from_stage]}${material ? " (underwriting details changed)" : ""}.`;
}

export function validateBookingDetails(d: Partial<BookingDetailsInput> | null | undefined): BookingDetailsInput {
  const errors: Record<string, string> = {};
  const text = (v: unknown, key: string, label: string, min: number, max: number) => {
    const s = String(v ?? "").trim();
    if (s.length < min) errors[key] = `Enter ${label}.`;
    else if (s.length > max) errors[key] = `${label} is too long.`;
    return s;
  };
  const pattern = (v: unknown, key: string, label: string) => {
    const s = String(v ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9 _/-]{1,39}$/.test(s)) errors[key] = `Enter a valid ${label}.`;
    return s;
  };
  const branchName = text(d?.branchName, "branchName", "the branch name", 2, 120);
  const branchCode = pattern(d?.branchCode, "branchCode", "branch code");
  const rmName = text(d?.rmName, "rmName", "the Relationship Manager's name", 3, 120);
  const daoCode = pattern(d?.daoCode, "daoCode", "DAO code");
  const disbursementLedgerAccount = text(d?.disbursementLedgerAccount, "disbursementLedgerAccount", "the disbursement ledger account", 2, 120);
  const ledgerAccountNumber = String(d?.ledgerAccountNumber ?? "").replace(/\s+/g, "");
  if (!/^\d{10,20}$/.test(ledgerAccountNumber)) errors.ledgerAccountNumber = "Enter the current and active ledger account number (10–20 digits).";
  const method = String(d?.repaymentMethod ?? "").toUpperCase();
  if (!["MONTHLY", "QUARTERLY", "WEEKLY"].includes(method)) errors.repaymentMethod = "Choose the repayment method.";
  if (Object.keys(errors).length) throw invalid("Check the booking details.", errors);
  return { branchName, branchCode, rmName, daoCode, disbursementLedgerAccount, ledgerAccountNumber, repaymentMethod: method as RepaymentMethod };
}

/** Store the booking details once per request (the booking itself is idempotent). */
export async function recordBookingDetails(tx: Tx, ctx: Ctx, appId: string, d: BookingDetailsInput) {
  await tx.query(
    `INSERT INTO booking_details (application_id, branch_name, branch_code, rm_name, dao_code, disbursement_ledger_account, ledger_account_number, repayment_method, recorded_by, recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (application_id) DO UPDATE SET branch_name = EXCLUDED.branch_name, branch_code = EXCLUDED.branch_code, rm_name = EXCLUDED.rm_name,
       dao_code = EXCLUDED.dao_code, disbursement_ledger_account = EXCLUDED.disbursement_ledger_account, ledger_account_number = EXCLUDED.ledger_account_number,
       repayment_method = EXCLUDED.repayment_method, recorded_by = EXCLUDED.recorded_by, recorded_at = EXCLUDED.recorded_at`,
    [appId, d.branchName, d.branchCode, d.rmName, d.daoCode, d.disbursementLedgerAccount, d.ledgerAccountNumber, d.repaymentMethod, ctx.actor?.staffId ?? null, ctx.now],
  );
}

export function validateBooking(b: BookingInput | undefined, approvedKobo: number): BookingInput {
  const errors: Record<string, string> = {};
  if (!b) throw invalid("Enter the disbursement details.");
  if (!Number.isSafeInteger(b.amountKobo) || b.amountKobo <= 0) errors.amount = "Enter the disbursed amount.";
  else if (overPlatformMax(b.amountKobo)) errors.amount = PLATFORM_MAX_MESSAGE;
  else if (b.amountKobo > approvedKobo) errors.amount = `Disbursed amount cannot exceed the approved amount (${formatKobo(approvedKobo)}).`;
  if (!isValidDateString(b.disbursedOn)) errors.disbursedOn = "Enter the disbursement date.";
  const ref = (b.transactionRef ?? "").trim();
  if (!/^[A-Za-z0-9\-/_.]{4,64}$/.test(ref)) errors.transactionRef = "Enter the transaction reference (4–64 letters, digits or - / _ .).";
  if (!b.schedule?.length) errors.schedule = "Enter the repayment date or instalment schedule.";
  else {
    let prev = b.disbursedOn;
    b.schedule.forEach((s, i) => {
      if (!isValidDateString(s.dueDate)) errors[`schedule.${i}.dueDate`] = "Enter a valid due date.";
      else if (isValidDateString(prev) && s.dueDate <= prev) errors[`schedule.${i}.dueDate`] = "Due dates must be after the disbursement date and in order.";
      else prev = s.dueDate;
      if (!Number.isSafeInteger(s.amountKobo) || s.amountKobo <= 0) errors[`schedule.${i}.amount`] = "Enter the instalment amount.";
    });
  }
  let details: BookingDetailsInput | null = null;
  try {
    details = validateBookingDetails(b);
  } catch (e) {
    if (e instanceof DomainError && e.fields) Object.assign(errors, e.fields);
    else throw e;
  }
  if (Object.keys(errors).length) throw invalid("Check the disbursement details.", errors);
  return { ...b, ...details!, transactionRef: ref };
}

async function book(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow, booking: BookingInput | undefined): Promise<string> {
  const existing = await tx.query("SELECT 1 FROM disbursements WHERE application_id = $1", [app.id]);
  if (existing.rowCount) throw conflict("This request has already been disbursed.");
  // Approved amount = principal of the assessment the credit approvals were based on.
  const approvedSnap = await approvedAssessment(tx, app.id);
  const approved = Number((approvedSnap?.outputs as { amountApprovedKobo?: number } | undefined)?.amountApprovedKobo ?? app.requested_amount_kobo);
  const b = validateBooking(booking, approved);
  const cad = await bookingBlockers(tx, app.id, b.transactionRef);
  if (cad.length) throw gate(cad.join(" "));
  const dup = await tx.query("SELECT 1 FROM disbursements WHERE transaction_ref = $1", [b.transactionRef]);
  if (dup.rowCount) throw conflict("This transaction reference is already recorded against another booking.");
  await recordDecision(tx, ctx, app, task, "DISBURSED", null);
  await completeTask(tx, ctx, task, "DISBURSED", { transactionRef: b.transactionRef });
  const d = await tx.query<{ id: string }>(
    `INSERT INTO disbursements (application_id, amount_kobo, approved_amount_kobo, disbursed_on, transaction_ref, recorded_by, recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [app.id, b.amountKobo, approved, b.disbursedOn, b.transactionRef, ctx.actor!.staffId, ctx.now],
  );
  for (const [i, s] of b.schedule.entries()) {
    await tx.query(`INSERT INTO repayment_instalments (application_id, disbursement_id, seq, due_date, amount_kobo) VALUES ($1,$2,$3,$4,$5)`, [app.id, d.rows[0].id, i + 1, s.dueDate, s.amountKobo]);
  }
  await tx.query("UPDATE applications SET disbursed_at = $2 WHERE id = $1", [app.id, ctx.now]);
  await recordBookingDetails(tx, ctx, app.id, b);
  app.status = "BOOKED";
  await audit(tx, ctx, {
    action: "DISBURSEMENT_RECORDED",
    applicationId: app.id,
    stage: task.stage,
    details: { amountKobo: b.amountKobo, disbursedOn: b.disbursedOn, transactionRef: b.transactionRef, instalments: b.schedule.length, note: "Recorded attestation; no funds transfer is triggered by this system." },
  });
  const recipients = [await staffEmail(tx, app.pack_co3_id), await staffEmail(tx, app.initiator_id)].filter((x): x is string => !!x);
  await enqueueEmail(tx, ctx.now, {
    kind: "DISBURSED",
    dedupeKey: `disbursed:${app.id}`,
    applicationId: app.id,
    to: recipients,
    subject: `${PLATFORM_NAME} ${app.ref}: disbursed`,
    text: simpleEmail([
      `Request ${app.ref} (${app.customer_name}) has been booked as disbursed.`,
      `Amount: ${formatKobo(b.amountKobo)}`,
      `Disbursement date: ${b.disbursedOn}`,
      `Transaction reference: ${b.transactionRef}`,
      `Repayments: ${b.schedule.map((s) => `${s.dueDate} ${formatKobo(s.amountKobo)}`).join("; ")}`,
      "",
      `Next: Credit Officer 3 completes the process. ${caseLink(app.id)}`,
    ]),
  });
  const chosen = await chooseAssignee(tx, app, "COMPLETION", { preferred: app.pack_co3_id });
  await moveTo(tx, ctx, app, "COMPLETION", chosen);
  // Disbursement Officer 1 checked the pack; tell them when Disbursement Officer 2 approves/books.
  if (app.do1_id) {
    await notify(tx, ctx.now, {
      recipientId: app.do1_id,
      kind: "DO2_BOOKED",
      title: `${app.ref}: disbursement booked`,
      body: `Disbursement Officer 2 approved and recorded the disbursement for ${app.ref} (${formatKobo(b.amountKobo)}).`,
      applicationId: app.id,
      link: `/requests/${app.id}`,
      dedupeKey: `do2-booked:${app.id}`,
    });
    const do1Email = await staffEmail(tx, app.do1_id);
    if (do1Email)
      await enqueueEmail(tx, ctx.now, {
        kind: "DO2_BOOKED",
        dedupeKey: `do2-booked:${app.id}`,
        applicationId: app.id,
        to: [do1Email],
        subject: `${PLATFORM_NAME} ${app.ref}: disbursement booked`,
        text: simpleEmail([`Disbursement Officer 2 approved and recorded the disbursement for ${app.ref} (${formatKobo(b.amountKobo)}).`, "", `View the request: ${caseLink(app.id)}`]),
      });
  }
  if ((app.product_code ?? "WAKEELBOOST") === "WAKEELBOOST") {
    const pms = await notifyRoleHolders(tx, ctx.now, ["PRODUCT_MANAGER"], {
      kind: "PRODUCT_MANAGER_BOOKED",
      title: `${app.ref}: facility booked`,
      body: `WakeelBoost facility was booked for ${app.customer_name ?? "the customer"} (${formatKobo(b.amountKobo)}).`,
      applicationId: app.id,
      link: `/requests/${app.id}`,
      dedupeKey: `pm-booked:${app.id}`,
    });
    if (pms.length)
      await enqueueEmail(tx, ctx.now, {
        kind: "PRODUCT_MANAGER_BOOKED",
        dedupeKey: `pm-booked:${app.id}`,
        applicationId: app.id,
        to: pms.map((p) => p.email),
        subject: `${PLATFORM_NAME} ${app.ref}: WakeelBoost facility booked`,
        text: simpleEmail([`A WakeelBoost facility was booked for ${app.customer_name ?? "the customer"} (${formatKobo(b.amountKobo)}).`, "", `View the request: ${caseLink(app.id)}`]),
      });
  }
  return "Disbursement recorded. Credit Officer 3 and the initiator have been notified.";
}

export async function completeProcess(tx: Tx, ctx: Ctx, app: AppRow, task: TaskRow): Promise<string> {
  const members = (await tx.query<{ group_code: string; email: string }>("SELECT group_code, email FROM recipient_group_members ORDER BY group_code, email")).rows;
  const legal = members.filter((m) => m.group_code === "LEGAL").map((m) => m.email);
  const shariah = members.filter((m) => m.group_code === "SHARIAH").map((m) => m.email);
  if (!legal.length || !shariah.length) throw gate("Legal and Shariah Compliance recipient groups must be configured by the Super Admin before completing the process.");
  const already = await tx.query("SELECT 1 FROM closure_events WHERE application_id = $1", [app.id]);
  if (already.rowCount) throw conflict("The process has already been completed for this request.");
  await recordDecision(tx, ctx, app, task, "COMPLETE_PROCESS", null);
  await completeTask(tx, ctx, task, "COMPLETE_PROCESS");
  await tx.query("UPDATE applications SET process_completed_at=$2, process_completed_by=$3 WHERE id=$1", [app.id, ctx.now, ctx.actor!.staffId]);

  const docs = await currentCleanDocuments(tx, app.id);
  const total = docs.reduce((s, d) => s + Number(d.size_bytes), 0);
  const mode = total <= config.closureMaxAttachmentBytes ? "ATTACHMENTS" : "SECURE_LINK";
  const disb = (await tx.query("SELECT * FROM disbursements WHERE application_id = $1", [app.id])).rows[0];
  const inst = (await tx.query("SELECT * FROM repayment_instalments WHERE application_id = $1 ORDER BY seq", [app.id])).rows;
  const assessment = await latestAssessment(tx, app.id);
  const ce = await tx.query<{ id: string }>(
    `INSERT INTO closure_events (application_id, completed_by, completed_at, delivery_mode, groups, document_ids) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [app.id, ctx.actor!.staffId, ctx.now, mode, ["LEGAL", "SHARIAH"], docs.map((d) => d.id)],
  );
  const initiatorEmail = await staffEmail(tx, app.initiator_id);
  const out = await enqueueEmail(tx, ctx.now, {
    kind: "CLOSURE_PACK",
    dedupeKey: `closure:${app.id}`,
    applicationId: app.id,
    to: [...legal, ...shariah],
    cc: initiatorEmail ? [initiatorEmail] : [],
    subject: `${PLATFORM_NAME} ${app.ref}: closure pack and transaction summary`,
    text: simpleEmail([
      `Closure pack for request ${app.ref}.`,
      "",
      "Transaction summary",
      `Customer: ${app.customer_name}`,
      `Applicant type: ${app.applicant_type}`,
      `Approved amount: ${formatKobo(Number(app.requested_amount_kobo))}`,
      `Disbursed amount: ${formatKobo(Number(disb.amount_kobo))} on ${String(disb.disbursed_on instanceof Date ? lagosDate(disb.disbursed_on) : disb.disbursed_on).slice(0, 10)}`,
      `Transaction reference: ${disb.transaction_ref}`,
      `APR: ${assessment?.apr_percent ?? "—"}%   DSR: ${assessment?.dsr_percent ?? "—"}%`,
      `Repayment schedule: ${inst.map((i: { due_date: Date | string; amount_kobo: string }) => `${typeof i.due_date === "string" ? i.due_date : lagosDate(i.due_date)} ${formatKobo(Number(i.amount_kobo))}`).join("; ")}`,
      `Process completed: ${formatLagos(ctx.now)}`,
      "",
      `Document pack (${docs.length} files, ${(total / 1048576).toFixed(2)} MB): ${mode === "ATTACHMENTS" ? "attached" : "too large to attach - use the authenticated link"}`,
      ...docs.map((d) => `  - ${d.category} v${d.version_no}: ${d.filename}`),
      "",
      `Restricted authenticated access to the full pack: ${caseLink(app.id)}`,
    ]),
    attachmentDocumentIds: mode === "ATTACHMENTS" ? docs.map((d) => d.id) : [],
  });
  await tx.query("UPDATE closure_events SET outbox_id = $2 WHERE id = $1", [ce.rows[0].id, out.id]);
  await audit(tx, ctx, { action: "CLOSURE_PACK_QUEUED", applicationId: app.id, stage: task.stage, details: { mode, documents: docs.length, groups: ["LEGAL", "SHARIAH"], outboxId: out.id } });
  if (app.workflow === "RETAIL") {
    // Two-level flow: the asset delivery form was verified by the PDO; with no open fulfilment task, it is complete.
    if (app.disbursement_flow === "TWO_LEVEL" && !(await tx.query("SELECT 1 FROM fulfilment_tasks WHERE application_id = $1 AND status = 'OPEN'", [app.id])).rowCount) {
      await tx.query("UPDATE facilities SET fulfilment_status = CASE WHEN fulfilment_status = 'NOT_APPLICABLE' THEN fulfilment_status ELSE 'COMPLETED' END WHERE application_id = $1", [app.id]);
      await tx.query("UPDATE applications SET completed_at = $2 WHERE id = $1", [app.id, ctx.now]);
      await moveTo(tx, ctx, app, "COMPLETED", null);
      return "Process completed. Closure pack queued to Legal and Shariah Compliance. The facility stays active until it is fully repaid.";
    }
    const chosen = await chooseAssignee(tx, app, "FULFILMENT");
    await moveTo(tx, ctx, app, "FULFILMENT", chosen);
    return "Process completed. Closure pack queued to Legal and Shariah Compliance; fulfilment tasks are with the initiator.";
  }
  const chosen = await chooseAssignee(tx, app, "VENDOR_CONFIRMATION");
  await moveTo(tx, ctx, app, "VENDOR_CONFIRMATION", chosen);
  return "Process completed. Closure pack queued to Legal and Shariah Compliance (initiator copied).";
}

// ------------------------------------------------------------------ reminders

export const REMINDER_MIN_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Initiator reminder: only when the current assignment is older than six hours (rechecked here),
 * at most once per six hours per assignment, and deduplicated by idempotency key.
 */
export async function sendReminder(ctx: Ctx, appId: string, idempotencyKey: string): Promise<ActionResult> {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  try {
    return await withTx(async (tx) =>
      idempotent(tx, ctx, idempotencyKey, "REMINDER", appId, async () => {
        const app = await lockApp(tx, appId);
        if (app.initiator_id !== actor.staffId) throw forbidden("Only the initiator can send reminders.");
        const task = (await tx.query<TaskRow>("SELECT * FROM tasks WHERE application_id = $1 AND status = 'OPEN' FOR UPDATE", [appId])).rows[0];
        if (!task || !task.assignee_id || !task.assigned_at) throw conflict("There is no current assignee to remind.");
        if (task.assignee_id === actor.staffId) throw conflict("The request is currently with you.");
        const age = ctx.now.getTime() - new Date(task.assigned_at).getTime();
        if (age <= REMINDER_MIN_AGE_MS) throw gate("A reminder can be sent only when the current assignment is older than six hours.");
        const last = (await tx.query<{ sent_at: Date }>("SELECT sent_at FROM reminders WHERE task_id = $1 ORDER BY sent_at DESC LIMIT 1", [task.id])).rows[0];
        if (last && ctx.now.getTime() - new Date(last.sent_at).getTime() <= REMINDER_MIN_AGE_MS) {
          throw gate("A reminder for this assignment was already sent in the last six hours.");
        }
        const r = await tx.query<{ id: string }>("INSERT INTO reminders (application_id, task_id, sent_by, sent_at) VALUES ($1,$2,$3,$4) RETURNING id", [appId, task.id, actor.staffId, ctx.now]);
        const email = await staffEmail(tx, task.assignee_id);
        await enqueueEmail(tx, ctx.now, {
          kind: "REMINDER",
          dedupeKey: `reminder:${r.rows[0].id}`,
          applicationId: appId,
          to: [email!],
          subject: `Reminder: ${PLATFORM_NAME} ${app.ref} is awaiting your action`,
          text: simpleEmail([
            `${actor.name} sent a reminder about request ${app.ref} (${app.customer_name}).`,
            `Stage: ${STAGE_LABELS[task.stage]}`,
            `Assigned to you: ${formatLagos(task.assigned_at)} (${Math.floor(age / 3600000)} hours ago)`,
            "",
            `Open the case: ${caseLink(appId, task.id)}`,
          ]),
        });
        await audit(tx, ctx, { action: "REMINDER_SENT", actorRole: app.initiator_role, applicationId: appId, stage: task.stage, assignmentTo: task.assignee_id, details: { taskId: task.id, ageHours: Math.floor(age / 3600000) } });
        return { applicationId: appId, stage: app.stage, message: "Reminder sent." };
      }),
    );
  } catch (e) {
    if (e instanceof DomainError && (e.code === "FORBIDDEN" || e.code === "GATE")) {
      await auditOutsideTx(ctx, { action: "REMINDER_SENT", outcome: "DENIED", applicationId: appId, reason: e.message });
    }
    throw e;
  }
}

// ------------------------------------------------------------------ misc

export function defaultInitiatorRole(roles: string[]): InitiatorRole | null {
  return (roles.find((r) => isInitiatorRole(r)) as InitiatorRole | undefined) ?? null;
}

/** Equal instalments helper for the booking form (last instalment absorbs rounding). */
export function equalInstalments(totalKobo: number, count: number, firstDue: string, monthsApart = 1) {
  const base = Math.floor(totalKobo / count);
  const out: { dueDate: string; amountKobo: number }[] = [];
  for (let i = 0; i < count; i++) {
    const [y, m, d] = firstDue.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + i * monthsApart, Math.min(d, 28)));
    out.push({ dueDate: dt.toISOString().slice(0, 10), amountKobo: i === count - 1 ? totalKobo - base * (count - 1) : base });
  }
  return out;
}
export { addDaysToDateString, assetCostKobo, activeCalculator };
