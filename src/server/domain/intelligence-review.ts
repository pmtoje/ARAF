/**
 * ARAF Intelligence auto-review (Dec 2026).
 *
 * When an RM submits (or resubmits) a retail request, ARAF reviews it at once and starts Automatic Statement
 * Analysis (Periculum). The verdict is given straight away from what is known (SeedFi, affordability and product
 * policy, duplicates) and updated when Periculum finishes:
 *   GO       every check passed; the request carries on.
 *   JUSTIFY  the RM explains each flagged point; the reviewer cannot move the request on until every point is answered.
 *   FIX      returned to the RM to correct while nobody has acted on it yet; or the RM asks a Unit Head for an exception.
 * Every run is kept. Nothing here approves or declines credit: the reviewers still decide.
 */
import type { Db, Tx } from "../db";
import { withTx } from "../db";
import { systemCtx, type Ctx } from "../context";
import { audit } from "../audit";
import { conflict, forbidden, gate, invalid, notFound } from "../errors";
import { formatKobo } from "../money";
import { enqueueEmail } from "../notify/outbox";
import { caseLink, simpleEmail } from "../notify/templates";
import { notify, notifyRoleHolders } from "./notifications";
import { holdsRole } from "./access";
import { isEnabled } from "./switches";
import { chooseAssignee, type AppRow } from "./assignment";
import { STAGE_LABELS } from "./stages";

export type CheckOutcome = "GO" | "WARN" | "FIX" | "EXCEPTED" | "PENDING" | "NOT_AVAILABLE";
export interface ReviewCheck {
  key: string;
  title: string;
  detail: string;
  reading: string;
  expected: string;
  outcome: CheckOutcome;
  source: string;
}
export interface ReviewItem {
  key: string;
  kind: "JUSTIFY" | "FIX";
  title: string;
  detail: string;
}
export type Verdict = "GO" | "JUSTIFY" | "FIX";
type Trigger = "SUBMITTED" | "RESUBMITTED" | "PERICULUM";
type Periculum = "PENDING" | "DONE" | "NOT_AVAILABLE";

export interface ReviewRow {
  id: string;
  application_id: string;
  run_no: number;
  trigger: Trigger;
  verdict: Verdict;
  checks: ReviewCheck[];
  items: ReviewItem[];
  findings: import("./intelligence-findings").Finding[];
  periculum: Periculum;
  returned: boolean;
  created_at: Date;
}

const naira = (kobo: number) => formatKobo(Math.max(0, Math.round(kobo)));
const FORWARD_BLOCK_EXEMPT = ["RETURN", "DECLINE", "REJECT", "REQUEST_INITIATOR", "WITHDRAW"];
const JUSTIFY_MIN = 20;

// ------------------------------------------------------------------ the checks

async function seedfiCheck(q: Db, app: AppRow): Promise<ReviewCheck> {
  // The latest completed SeedFi check per person (applicant, or each director), as taken before submission.
  const people = (
    await q.query<{ person_label: string; outcome: "PASS" | "FAIR" | "FAIL" | null; score: number | null }>(
      "SELECT DISTINCT ON (person_key) person_label, outcome, score FROM credit_checks WHERE application_id = $1 AND status = 'COMPLETED' ORDER BY person_key, created_at DESC",
      [app.id],
    )
  ).rows;
  const base = { key: "SEEDFI", title: "Credit score (SeedFi)", expected: "Pass", source: "SeedFi" };
  if (!people.length) return { ...base, detail: "No SeedFi check is on file for this request.", reading: "Not run", outcome: "NOT_AVAILABLE" };
  const worst = people.find((p) => p.outcome === "FAIL") ?? people.find((p) => p.outcome === "FAIR") ?? people[0];
  const o = worst.outcome;
  const reading = `${o === "PASS" ? "Pass" : o === "FAIR" ? "Fair" : o === "FAIL" ? "Fail" : "—"}${worst.score != null ? ` · ${Math.round(Number(worst.score))}` : ""}`;
  if (o === "PASS") return { ...base, detail: `${people.length === 1 ? people[0].person_label : `All ${people.length} people`} checked.`, reading, outcome: "GO" };
  return {
    ...base,
    detail: `${worst.person_label}: the RM's Proceed with Reason is on file${o === "FAIL" ? "; Team Lead and Unit Head concurrence is required" : ""}.`,
    reading,
    outcome: "WARN",
  };
}

interface AssessmentOut {
  result?: string;
  blockedReasons?: string[];
  checks?: { rule: string; pass: boolean; detail: string }[];
  dsr?: { percent: number; maxPercent: number; pass: boolean };
  cap?: { applies: boolean; percent: number; maxPercent: number; pass: boolean };
}

async function affordabilityChecks(q: Db, app: AppRow, excepted: Set<string>): Promise<{ checks: ReviewCheck[]; items: ReviewItem[] }> {
  const row = (
    await q.query<{ inputs: { principalKobo?: number | null; tenorMonths?: number }; outputs: AssessmentOut }>(
      "SELECT inputs, outputs FROM retail_assessments WHERE application_id = $1 AND kind = 'PRELIMINARY' AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1",
      [app.id],
    )
  ).rows[0];
  const dsrBase = { key: "DSR", title: "Debt service ratio", source: "ARAF affordability" };
  const polBase = { key: "POLICY", title: "Product policy", source: "ARAF product policy" };
  if (!row) {
    return {
      checks: [
        { ...dsrBase, detail: "No affordability assessment was stored at submission.", reading: "Not assessed", expected: "", outcome: "NOT_AVAILABLE" },
        { ...polBase, detail: "No affordability assessment was stored at submission.", reading: "Not assessed", expected: "", outcome: "NOT_AVAILABLE" },
      ],
      items: [],
    };
  }
  const out = row.outputs ?? {};
  const checks: ReviewCheck[] = [];
  const items: ReviewItem[] = [];

  const dsr = out.dsr ? { ...out.dsr, percent: Number(out.dsr.percent), maxPercent: Number(out.dsr.maxPercent) } : null;
  if (!dsr || !Number.isFinite(dsr.percent)) checks.push({ ...dsrBase, detail: "The assessment has no debt service ratio.", reading: "—", expected: "", outcome: "NOT_AVAILABLE" });
  else {
    const reading = `${dsr.percent.toFixed(1)}%`;
    const expected = `Limit ${dsr.maxPercent}%`;
    const dsrException = (await q.query("SELECT 1 FROM policy_exceptions WHERE application_id = $1 AND type = 'DSR' AND status = 'APPROVED' LIMIT 1", [app.id])).rowCount;
    if (dsr.pass) checks.push({ ...dsrBase, detail: "Monthly repayment against recognised income is within the limit.", reading, expected, outcome: "GO" });
    else if (dsrException || excepted.has("DSR")) checks.push({ ...dsrBase, detail: "Above the limit; an exception has been approved.", reading, expected, outcome: "EXCEPTED" });
    else {
      const principal = Number(row.inputs?.principalKobo ?? 0);
      const suggestion = principal > 0 && dsr.percent > 0 ? ` Reduce the amount to about ${naira((principal * dsr.maxPercent) / dsr.percent)}, or extend the tenor, to come within the limit.` : " Reduce the amount or extend the tenor to come within the limit.";
      checks.push({ ...dsrBase, detail: "Monthly repayment is above the limit for this product.", reading, expected, outcome: "FIX" });
      items.push({ key: "DSR", kind: "FIX", title: `Debt service ratio ${reading} (limit ${dsr.maxPercent}%)`, detail: suggestion.trim() });
    }
  }

  const failures = [
    ...(out.blockedReasons ?? []).map((r, i) => ({ key: `POLICY:BLOCKED:${i}`, title: "Not assessable", detail: r })),
    ...(out.checks ?? []).filter((c) => !c.pass && !/dsr|debt service/i.test(c.rule)).map((c) => ({ key: `POLICY:${c.rule}`, title: c.rule, detail: c.detail })),
    ...(out.cap?.applies && !out.cap.pass ? [{ key: "POLICY:CAP", title: `Repayment cap ${Number(out.cap.percent).toFixed(1)}% (limit ${Number(out.cap.maxPercent)}%)`, detail: "Reduce the repayment to within the cap." }] : []),
  ];
  const open = failures.filter((f) => !excepted.has(f.key));
  if (!failures.length) checks.push({ ...polBase, detail: "Amount, tenor and other product rules are met.", reading: "Within policy", expected: "", outcome: "GO" });
  else if (!open.length) checks.push({ ...polBase, detail: "Outside policy; a Unit Head exception has been approved.", reading: `${failures.length} exception${failures.length === 1 ? "" : "s"}`, expected: "Within policy", outcome: "EXCEPTED" });
  else {
    checks.push({ ...polBase, detail: open.map((f) => f.title).join("; "), reading: `${open.length} rule${open.length === 1 ? "" : "s"} not met`, expected: "Within policy", outcome: "FIX" });
    for (const f of open) items.push({ key: f.key, kind: "FIX", title: f.title, detail: f.detail });
  }
  return { checks, items };
}

async function periculumChecks(q: Db, app: AppRow, periculum: Periculum, excepted: Set<string>): Promise<{ checks: ReviewCheck[]; items: ReviewItem[]; done: boolean }> {
  const riskBase = { key: "STATEMENT_RISK", title: "Statement risk (Periculum)", expected: "Low or Moderate", source: "Periculum" };
  const blBase = { key: "BLACKLIST", title: "Blacklist and bureau screen", expected: "No match", source: "Periculum Blacklist Search" };
  const { reliableAnalysis } = await import("./fi-governance");
  const analysis = await reliableAnalysis(q, app.id);
  if (!analysis) {
    const pending = periculum === "PENDING";
    const detail = pending ? "Automatic Statement Analysis is running. The verdict is updated when it finishes." : "Not available: Periculum is off or there is no bank statement on the request.";
    const outcome: CheckOutcome = pending ? "PENDING" : "NOT_AVAILABLE";
    return { checks: [{ ...riskBase, detail, reading: pending ? "Pending" : "Not available", outcome }, { ...blBase, detail, reading: pending ? "Pending" : "Not available", outcome }], items: [], done: false };
  }
  const { riskFor } = await import("./fi-risk");
  const risk = await riskFor(q, analysis.id);
  if (!risk) return { checks: [{ ...riskBase, detail: "The analysis has no risk profile.", reading: "—", outcome: "NOT_AVAILABLE" }], items: [], done: true };
  const checks: ReviewCheck[] = [];
  const items: ReviewItem[] = [];
  const why = risk.keyRisks.slice(0, 3).join("; ") || risk.headline;
  if (risk.grade === "LOW" || risk.grade === "MODERATE") checks.push({ ...riskBase, detail: risk.headline, reading: risk.gradeLabel, outcome: "GO" });
  else if (excepted.has("STATEMENT_RISK")) checks.push({ ...riskBase, detail: `${why}. A Unit Head exception has been approved.`, reading: risk.gradeLabel, outcome: "EXCEPTED" });
  else if (risk.grade === "ELEVATED") {
    checks.push({ ...riskBase, detail: why, reading: risk.gradeLabel, outcome: "WARN" });
    items.push({ key: "STATEMENT_RISK", kind: "JUSTIFY", title: `Statement risk: ${risk.gradeLabel}`, detail: `${why}. Explain what happened and whether it has been resolved.` });
  } else {
    checks.push({ ...riskBase, detail: why, reading: risk.gradeLabel, outcome: "FIX" });
    items.push({ key: "STATEMENT_RISK", kind: "FIX", title: `Statement risk: ${risk.gradeLabel}`, detail: `${why}. Outside the expected range: only a Unit Head exception can take it forward.` });
  }
  const screen = risk.indicators.filter((i) => i.source === "Periculum Blacklist Search");
  const hits = screen.filter((i) => i.level === "HIGH");
  if (!screen.length) checks.push({ ...blBase, detail: "The screen did not report for this customer.", reading: "Not reported", outcome: "NOT_AVAILABLE" });
  else if (!hits.length) checks.push({ ...blBase, detail: `${screen.length} result${screen.length === 1 ? "" : "s"} screened.`, reading: "No match", outcome: "GO" });
  else if (excepted.has("BLACKLIST")) checks.push({ ...blBase, detail: hits.map((h) => `${h.label}: ${h.value}`).join("; "), reading: `${hits.length} match${hits.length === 1 ? "" : "es"}`, outcome: "EXCEPTED" });
  else {
    checks.push({ ...blBase, detail: hits.map((h) => `${h.label}: ${h.value}`).join("; "), reading: `${hits.length} match${hits.length === 1 ? "" : "es"}`, outcome: "FIX" });
    items.push({ key: "BLACKLIST", kind: "FIX", title: "Blacklist or bureau match", detail: `${hits.map((h) => `${h.label}: ${h.value}`).join("; ")}. Resolve it with the customer, or ask the Unit Head for an exception.` });
  }
  return { checks, items, done: true };
}

async function duplicateCheck(q: Db, app: AppRow): Promise<{ check: ReviewCheck; item: ReviewItem | null }> {
  const base = { key: "DUPLICATE", title: "Duplicate request", expected: "None in 90 days", source: "ARAF" };
  // Another live retail request in the last 90 days for the same customer record or the same BVN (SeedFi checks).
  const others = (
    await q.query<{ ref: string; stage: string }>(
      `SELECT DISTINCT a.ref, a.stage FROM applications a
        WHERE a.id <> $1 AND a.workflow = 'RETAIL' AND a.submitted_at > $2::timestamptz - interval '90 days'
          AND a.stage NOT IN ('WITHDRAWN','REJECTED','EXPIRED','DRAFT')
          AND ((a.customer_id IS NOT NULL AND a.customer_id = $3)
               OR EXISTS (SELECT 1 FROM credit_checks o JOIN credit_checks m ON m.bvn_hash = o.bvn_hash
                           WHERE o.application_id = a.id AND m.application_id = $1 AND o.bvn_hash IS NOT NULL))
        ORDER BY a.ref LIMIT 5`,
      [app.id, app.submitted_at ?? new Date(), app.customer_id],
    )
  ).rows;
  if (!others.length) return { check: { ...base, detail: "No other request for this customer in the last 90 days.", reading: "None", outcome: "GO" }, item: null };
  const refs = others.map((o) => o.ref).join(", ");
  return {
    check: { ...base, detail: `Also on file: ${refs}.`, reading: `${others.length} other request${others.length === 1 ? "" : "s"}`, outcome: "WARN" },
    item: { key: "DUPLICATE", kind: "JUSTIFY", title: "Possible duplicate request", detail: `${refs} ${others.length === 1 ? "is" : "are"} also on file for this customer. Explain why this one is needed (a different asset, a top-up, or the earlier one withdrawn).` },
  };
}

/** Item keys covered by an approved Unit Head exception on this request. */
async function exceptedKeys(q: Db, appId: string): Promise<Set<string>> {
  const r = await q.query<{ item_keys: string[] }>("SELECT item_keys FROM intelligence_exceptions WHERE application_id = $1 AND status = 'APPROVED'", [appId]);
  return new Set(r.rows.flatMap((x) => x.item_keys));
}

export async function computeReview(q: Db, app: AppRow, periculum: Periculum) {
  const excepted = await exceptedKeys(q, app.id);
  const seedfi = await seedfiCheck(q, app);
  const aff = await affordabilityChecks(q, app, excepted);
  const per = await periculumChecks(q, app, periculum, excepted);
  const dup = await duplicateCheck(q, app);
  const checks = [seedfi, ...aff.checks, ...per.checks, dup.check];
  const items = [...aff.items, ...per.items, ...(dup.item ? [dup.item] : [])];
  const verdict: Verdict = items.some((i) => i.kind === "FIX") ? "FIX" : items.some((i) => i.kind === "JUSTIFY") ? "JUSTIFY" : "GO";
  // Advisory: the documents against the calculator. Shown in the report; never changes the verdict.
  const { documentFindings } = await import("./intelligence-findings");
  const findings = await documentFindings(q, app, periculum === "PENDING" && !per.done);
  return { checks, items, verdict, findings, periculum: per.done ? ("DONE" as const) : periculum };
}

// ------------------------------------------------------------------ running the review

export async function latestReview(q: Db, appId: string): Promise<ReviewRow | null> {
  return (await q.query<ReviewRow>("SELECT * FROM intelligence_reviews WHERE application_id = $1 AND superseded_at IS NULL ORDER BY run_no DESC LIMIT 1", [appId])).rows[0] ?? null;
}

async function liveAnswers(q: Db, appId: string): Promise<Map<string, { text: string; given_at: Date; name: string }>> {
  const r = await q.query<{ item_key: string; text: string; given_at: Date; name: string }>(
    "SELECT j.item_key, j.text, j.given_at, s.full_name AS name FROM intelligence_justifications j JOIN staff s ON s.id = j.given_by WHERE j.application_id = $1 AND j.superseded_at IS NULL",
    [appId],
  );
  return new Map(r.rows.map((x) => [x.item_key, x]));
}

/**
 * Review the request now. Called inside the submission/resubmission transaction (with the RM's ctx) and when the
 * statement analysis ARAF started finishes. Returns the verdict and a message for the RM, or null when switched off.
 */
const running = new Set<string>();

export async function runAutoReview(tx: Tx, ctx: Ctx, app: AppRow, trigger: Trigger, opts: { mayReturn?: boolean } = {}): Promise<{ verdict: Verdict; message: string } | null> {
  if (app.workflow !== "RETAIL" || !(await isEnabled(tx, "ARAF_AUTO_REVIEW"))) return null;
  running.add(app.id);
  try {
    return await review(tx, ctx, app, trigger, opts.mayReturn ?? true);
  } finally {
    running.delete(app.id);
  }
}

async function review(tx: Tx, ctx: Ctx, app: AppRow, trigger: Trigger, mayReturn: boolean): Promise<{ verdict: Verdict; message: string }> {
  const sys = systemCtx(ctx.now);
  const prev = await latestReview(tx, app.id);
  let periculum: Periculum = "NOT_AVAILABLE";
  if (trigger === "PERICULUM") periculum = "DONE";
  else {
    const { autoStartAnalysis } = await import("./statement-analysis");
    periculum = await autoStartAnalysis(tx, sys, app);
  }
  const r = await computeReview(tx, app, periculum);
  const runNo = (prev?.run_no ?? 0) + 1;
  if (prev) await tx.query("UPDATE intelligence_reviews SET superseded_at = $2 WHERE application_id = $1 AND superseded_at IS NULL", [app.id, ctx.now]);

  // Return to the RM only while nobody has acted on the request since it was (re)submitted.
  const openTask = (await tx.query<{ id: string; stage: string; assignee_id: string | null; assignee_role: string }>("SELECT id, stage, assignee_id, assignee_role FROM tasks WHERE application_id = $1 AND status = 'OPEN' ORDER BY seq DESC LIMIT 1", [app.id])).rows[0];
  let untouched = !!openTask && openTask.stage !== "INITIATOR_CORRECTION" && openTask.stage !== "DRAFT";
  if (untouched && trigger === "PERICULUM" && prev) {
    const acted = await tx.query("SELECT 1 FROM decisions WHERE application_id = $1 AND created_at > $2 AND invalidated_at IS NULL LIMIT 1", [app.id, prev.created_at]);
    untouched = !acted.rowCount;
  }
  // After a person returned the request and the RM resubmitted, it goes back to that person: ARAF flags, never returns.
  const returning = r.verdict === "FIX" && untouched && mayReturn;
  const review = (
    await tx.query<ReviewRow>(
      `INSERT INTO intelligence_reviews (application_id, version_id, run_no, trigger, verdict, checks, items, findings, periculum, returned, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [app.id, app.current_version_id, runNo, trigger, r.verdict, JSON.stringify(r.checks), JSON.stringify(r.items), JSON.stringify(r.findings), r.periculum, returning, ctx.now],
    )
  ).rows[0];
  await audit(tx, sys, {
    action: "INTELLIGENCE_REVIEW_COMPLETED",
    actorRole: "SYSTEM",
    applicationId: app.id,
    stage: app.stage,
    details: { reviewId: review.id, run: runNo, trigger, verdict: r.verdict, periculum: r.periculum, items: r.items.map((i) => `${i.kind}:${i.key}`), returned: returning },
  });

  const link = `${caseLink(app.id)}?tab=intelligence`;
  const answers = await liveAnswers(tx, app.id);
  const toJustify = r.items.filter((i) => i.kind === "JUSTIFY" && !answers.has(i.key));
  const fixes = r.items.filter((i) => i.kind === "FIX");
  let message: string;
  if (returning) {
    await systemReturn(tx, sys, app, openTask!, `ARAF Intelligence review: fix before resubmitting. ${fixes.map((f, i) => `${i + 1}) ${f.title}: ${f.detail}`).join(" ")}`);
    message = `ARAF Intelligence returned the request to you to fix ${fixes.length} point${fixes.length === 1 ? "" : "s"}. Fix and resubmit, or ask the Unit Head for an exception.`;
  } else if (r.verdict === "FIX") {
    message = mayReturn ? "ARAF Intelligence flagged points to fix after the review had started; the reviewers have been told." : "ARAF Intelligence flagged points for the reviewer; the request has gone back to the person who returned it.";
    for (const to of [app.initiator_id, openTask?.assignee_id].filter((x): x is string => !!x))
      await notify(tx, ctx.now, { recipientId: to, kind: "INTELLIGENCE_REVIEW", title: `ARAF Intelligence: points to fix · ${app.ref}`, body: fixes.map((f) => f.title).join("; "), applicationId: app.id, link: `/requests/${app.id}?tab=intelligence`, dedupeKey: `intel:${review.id}:${to}` });
  } else if (toJustify.length) {
    message = `ARAF Intelligence: justify ${toJustify.length} point${toJustify.length === 1 ? "" : "s"} on the ARAF Intelligence tab. The reviewer cannot move the request on until you do.`;
    await notify(tx, ctx.now, { recipientId: app.initiator_id, kind: "INTELLIGENCE_REVIEW", title: `Justify ${toJustify.length} point${toJustify.length === 1 ? "" : "s"} · ${app.ref}`, body: toJustify.map((i) => i.title).join("; "), applicationId: app.id, link: `/requests/${app.id}?tab=intelligence`, dedupeKey: `intel:${review.id}` });
    const rm = (await tx.query<{ email: string }>("SELECT email FROM staff WHERE id = $1", [app.initiator_id])).rows[0];
    if (rm)
      await enqueueEmail(tx, ctx.now, {
        kind: "INTELLIGENCE_REVIEW",
        dedupeKey: `intel:${review.id}`,
        applicationId: app.id,
        to: [rm.email],
        subject: `Justify ${toJustify.length} point${toJustify.length === 1 ? "" : "s"}: ${app.ref}`,
        text: simpleEmail([`ARAF Intelligence reviewed ${app.ref} (${app.customer_name ?? "customer"}) and needs your justification on:`, "", ...toJustify.map((i) => `- ${i.title}: ${i.detail}`), "", `Answer on the ARAF Intelligence tab: ${link}`]),
      });
  } else {
    message = r.verdict === "JUSTIFY" ? "ARAF Intelligence: your earlier justifications cover every flagged point." : r.periculum === "PENDING" ? "ARAF Intelligence: Go so far. Statement analysis is still running; the review updates when it finishes." : "ARAF Intelligence: Go. Every check passed.";
    await notify(tx, ctx.now, { recipientId: app.initiator_id, kind: "INTELLIGENCE_REVIEW", title: `ARAF Intelligence: ${r.verdict === "GO" ? "Go" : "Justified"} · ${app.ref}`, body: message, applicationId: app.id, link: `/requests/${app.id}?tab=intelligence`, dedupeKey: `intel:${review.id}` });
  }
  return { verdict: r.verdict, message };
}

/** A return recorded as ARAF Intelligence (no staff member): the RM corrects and resubmits as for any return. */
async function systemReturn(tx: Tx, sys: Ctx, app: AppRow, task: { id: string; stage: string; assignee_id: string | null; assignee_role: string }, reason: string) {
  const { moveTo } = await import("./workflow");
  const c = await tx.query<{ id: string }>(
    `INSERT INTO corrections (application_id, parent_id, from_stage, from_assignee_id, from_role, to_stage, reason, requested_by, baseline_version_id, baseline_reports, created_at, recipient_id)
     VALUES ($1,NULL,$2,$3,$4,'INITIATOR_CORRECTION',$5,NULL,$6,'[]',$7,$8) RETURNING id`,
    [app.id, task.stage, task.assignee_id, task.assignee_role, reason, app.current_version_id, sys.now, app.initiator_id],
  );
  app.active_correction_id = c.rows[0].id;
  // A correction restarts the review chain: a reviewer's earlier "do not concur" must not block it after rework.
  await (await import("./credit-exception")).reopenReviewerAcknowledgements(tx, sys, app.id);
  await tx.query("UPDATE tasks SET status = 'COMPLETED', completed_at = $2, completed_by = NULL, outcome = 'RETURNED_BY_ARAF_INTELLIGENCE' WHERE id = $1", [task.id, sys.now]);
  await audit(tx, sys, { action: "CORRECTION_REQUESTED", actorRole: "SYSTEM", applicationId: app.id, stage: task.stage as never, reason, details: { correctionId: c.rows[0].id, toStage: "INITIATOR_CORRECTION", by: "ARAF Intelligence" } });
  const chosen = await chooseAssignee(tx, app, "INITIATOR_CORRECTION");
  await moveTo(tx, sys, app, "INITIATOR_CORRECTION", chosen, reason);
  await notify(tx, sys.now, { recipientId: app.initiator_id, kind: "CORRECTION_REQUESTED", title: `Returned by ARAF Intelligence · ${app.ref}`, body: reason, applicationId: app.id, link: `/requests/${app.id}?tab=intelligence`, dedupeKey: `intel-return:${c.rows[0].id}` });
  const rm = (await tx.query<{ email: string }>("SELECT email FROM staff WHERE id = $1", [app.initiator_id])).rows[0];
  if (rm)
    await enqueueEmail(tx, sys.now, {
      kind: "INTELLIGENCE_REVIEW",
      dedupeKey: `intel-return:${c.rows[0].id}`,
      applicationId: app.id,
      to: [rm.email],
      subject: `Returned to fix: ${app.ref}`,
      text: simpleEmail([`ARAF Intelligence reviewed ${app.ref} (${app.customer_name ?? "customer"}) and returned it to you from ${STAGE_LABELS[task.stage as keyof typeof STAGE_LABELS] ?? task.stage}.`, "", reason, "", `Fix and resubmit, or ask the Unit Head for an exception: ${caseLink(app.id)}?tab=intelligence`]),
    });
}

/** The statement analysis ARAF started has finished: update the review if one is waiting for it. */
export async function reviewAfterAnalysis(tx: Tx, appId: string, now: Date) {
  // An analysis that finishes at once (reused statements) is picked up by the review that started it.
  if (running.has(appId)) return;
  const prev = await latestReview(tx, appId);
  if (!prev || prev.periculum !== "PENDING") return;
  const { lockApp, persistApp } = await import("./workflow");
  const app = await lockApp(tx, appId);
  // If the request is back with a reviewer after a person returned it, ARAF flags only (the same rule as on resubmission).
  const last = (await tx.query<{ requested_by: string | null }>("SELECT requested_by FROM corrections WHERE application_id = $1 AND resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 1", [appId])).rows[0];
  await runAutoReview(tx, systemCtx(now), app, "PERICULUM", { mayReturn: !last?.requested_by });
  await persistApp(tx, app, now);
}

// ------------------------------------------------------------------ JUSTIFY: the RM answers; the reviewer waits

/** Refuses moving the request on while a JUSTIFY point has no answer from the RM (returns and declines stay open). */
export async function requireIntelligenceAnswers(tx: Tx, app: AppRow, action: string) {
  if (app.workflow !== "RETAIL" || FORWARD_BLOCK_EXEMPT.includes(action)) return;
  const r = await latestReview(tx, app.id);
  if (!r) return;
  const answers = await liveAnswers(tx, app.id);
  const open = r.items.filter((i) => i.kind === "JUSTIFY" && !answers.has(i.key));
  if (open.length) throw gate(`Waiting for the RM to justify ${open.length} point${open.length === 1 ? "" : "s"} on the ARAF Intelligence review (${open.map((i) => i.title).join("; ")}).`);
}

export async function submitJustifications(ctx: Ctx, appId: string, answers: Record<string, string>) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  return withTx(async (tx) => {
    const { lockApp } = await import("./workflow");
    const app = await lockApp(tx, appId);
    if (actor.staffId !== app.initiator_id) throw forbidden("Only the RM who submitted the request can justify it.");
    const r = await latestReview(tx, appId);
    if (!r) throw notFound("There is no ARAF Intelligence review on this request.");
    const asked = r.items.filter((i) => i.kind === "JUSTIFY");
    const given = asked.filter((i) => (answers[i.key] ?? "").trim());
    if (!given.length) throw invalid("Write a justification for each point.");
    const fields: Record<string, string> = {};
    for (const i of given) if (answers[i.key].trim().length < JUSTIFY_MIN) fields[i.key] = `At least ${JUSTIFY_MIN} characters.`;
    if (Object.keys(fields).length) throw invalid(`Each justification needs at least ${JUSTIFY_MIN} characters.`, fields);
    for (const i of given) {
      await tx.query("UPDATE intelligence_justifications SET superseded_at = $3 WHERE application_id = $1 AND item_key = $2 AND superseded_at IS NULL", [appId, i.key, ctx.now]);
      await tx.query("INSERT INTO intelligence_justifications (application_id, item_key, text, given_by, given_at, review_id) VALUES ($1,$2,$3,$4,$5,$6)", [appId, i.key, answers[i.key].trim(), actor.staffId, ctx.now, r.id]);
    }
    await audit(tx, ctx, { action: "INTELLIGENCE_JUSTIFIED", applicationId: appId, stage: app.stage, details: { reviewId: r.id, items: given.map((i) => i.key) } });
    const live = await liveAnswers(tx, appId);
    const left = asked.filter((i) => !live.has(i.key)).length;
    if (!left) {
      const t = (await tx.query<{ assignee_id: string | null }>("SELECT assignee_id FROM tasks WHERE application_id = $1 AND status = 'OPEN' ORDER BY seq DESC LIMIT 1", [appId])).rows[0];
      if (t?.assignee_id)
        await notify(tx, ctx.now, { recipientId: t.assignee_id, kind: "INTELLIGENCE_REVIEW", title: `Justification received · ${app.ref}`, body: "The RM has justified every point on the ARAF Intelligence review. You can now act on the request.", applicationId: appId, link: `/requests/${appId}?tab=intelligence`, dedupeKey: `intel-justified:${r.id}` });
    }
    return { left };
  });
}

// ------------------------------------------------------------------ FIX: a Unit Head exception

export async function requestIntelligenceException(ctx: Ctx, appId: string, reason: string) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const why = (reason ?? "").trim();
  if (why.length < 20) throw invalid("Explain why an exception is needed (at least 20 characters).", { reason: "At least 20 characters." });
  return withTx(async (tx) => {
    const { lockApp } = await import("./workflow");
    const app = await lockApp(tx, appId);
    if (actor.staffId !== app.initiator_id) throw forbidden("Only the RM who submitted the request can ask for an exception.");
    const r = await latestReview(tx, appId);
    const keys = (r?.items ?? []).filter((i) => i.kind === "FIX").map((i) => i.key);
    if (!r || !keys.length) throw conflict("There is nothing on the ARAF Intelligence review that needs an exception.");
    const open = await tx.query("SELECT 1 FROM intelligence_exceptions WHERE application_id = $1 AND status = 'REQUESTED'", [appId]);
    if (open.rowCount) throw conflict("An exception request is already waiting for the Unit Head.");
    const ex = await tx.query<{ id: string }>("INSERT INTO intelligence_exceptions (application_id, review_id, item_keys, reason, requested_by, requested_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [appId, r.id, keys, why, actor.staffId, ctx.now]);
    await audit(tx, ctx, { action: "INTELLIGENCE_EXCEPTION_REQUESTED", applicationId: appId, stage: app.stage, reason: why, details: { exceptionId: ex.rows[0].id, items: keys } });
    // The request's own Unit Head where the route names one; otherwise every Unit Head.
    let uh: string | null = null;
    try {
      uh = (await chooseAssignee(tx, app, "UNIT_HEAD_REVIEW")).staffId;
    } catch {
      uh = null;
    }
    const n = { kind: "INTELLIGENCE_EXCEPTION", title: `Exception requested · ${app.ref}`, body: `${app.customer_name ?? "Customer"}: ${r.items.filter((i) => i.kind === "FIX").map((i) => i.title).join("; ")}. Reason: ${why}`, applicationId: appId, link: `/requests/${appId}?tab=intelligence`, dedupeKey: `intel-ex:${ex.rows[0].id}` };
    if (uh && uh !== actor.staffId) await notify(tx, ctx.now, { recipientId: uh, ...n });
    else await notifyRoleHolders(tx, ctx.now, ["UNIT_HEAD"], n);
    return ex.rows[0].id;
  });
}

export async function decideIntelligenceException(ctx: Ctx, exceptionId: string, approve: boolean, note: string) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const why = (note ?? "").trim();
  if (why.length < 5) throw invalid("Give the reason for your decision.", { note: "Reason required." });
  return withTx(async (tx) => {
    if (!(await holdsRole(tx, actor.staffId, "UNIT_HEAD"))) throw forbidden("Only a Unit Head can decide this exception.");
    const ex = (await tx.query<{ id: string; application_id: string; requested_by: string; status: string; item_keys: string[] }>("SELECT * FROM intelligence_exceptions WHERE id = $1 FOR UPDATE", [exceptionId])).rows[0];
    if (!ex) throw notFound("Exception request not found.");
    if (ex.status !== "REQUESTED") throw conflict("This exception has already been decided.");
    const app = (await tx.query<{ ref: string; initiator_id: string; assigned_rm_id: string | null }>("SELECT ref, initiator_id, assigned_rm_id FROM applications WHERE id = $1", [ex.application_id])).rows[0];
    if ([ex.requested_by, app.initiator_id, app.assigned_rm_id].includes(actor.staffId)) throw forbidden("You cannot decide an exception on your own request.");
    await tx.query("UPDATE intelligence_exceptions SET status = $2, decided_by = $3, decided_at = $4, decision_note = $5 WHERE id = $1", [exceptionId, approve ? "APPROVED" : "DECLINED", actor.staffId, ctx.now, why]);
    await audit(tx, ctx, { action: approve ? "INTELLIGENCE_EXCEPTION_APPROVED" : "INTELLIGENCE_EXCEPTION_DECLINED", actorRole: "UNIT_HEAD", applicationId: ex.application_id, reason: why, details: { exceptionId, items: ex.item_keys } });
    await notify(tx, ctx.now, {
      recipientId: app.initiator_id,
      kind: "INTELLIGENCE_EXCEPTION",
      title: `Exception ${approve ? "approved" : "declined"} · ${app.ref}`,
      body: approve ? `The Unit Head approved the exception: ${why}. Resubmit the request to continue.` : `The Unit Head declined the exception: ${why}. Fix the points and resubmit.`,
      applicationId: ex.application_id,
      link: `/requests/${ex.application_id}?tab=intelligence`,
      dedupeKey: `intel-ex-decided:${exceptionId}`,
    });
  });
}

// ------------------------------------------------------------------ the report

export interface ReviewView {
  review: ReviewRow;
  runs: number;
  minutesAfterSubmission: number | null;
  answers: Record<string, { text: string; given_at: Date; name: string }>;
  exception: { id: string; status: string; reason: string; requested_at: Date; decided_at: Date | null; decision_note: string | null; decided_by_name: string | null; item_keys: string[] } | null;
  canJustify: boolean;
  canRequestException: boolean;
  canDecideException: boolean;
}

export async function reviewView(q: Db, appId: string, staffId: string): Promise<ReviewView | null> {
  const review = await latestReview(q, appId);
  if (!review) return null;
  const app = (await q.query<{ initiator_id: string; assigned_rm_id: string | null; stage: string; submitted_at: Date | null }>("SELECT initiator_id, assigned_rm_id, stage, submitted_at FROM applications WHERE id = $1", [appId])).rows[0];
  const runs = Number((await q.query<{ n: string }>("SELECT count(*) AS n FROM intelligence_reviews WHERE application_id = $1", [appId])).rows[0].n);
  const first = (await q.query<{ created_at: Date }>("SELECT created_at FROM intelligence_reviews WHERE application_id = $1 ORDER BY run_no LIMIT 1", [appId])).rows[0];
  const answers = Object.fromEntries(await liveAnswers(q, appId));
  const exception =
    (
      await q.query<ReviewView["exception"] & object>(
        "SELECT e.id, e.status, e.reason, e.requested_at, e.decided_at, e.decision_note, s.full_name AS decided_by_name, e.item_keys FROM intelligence_exceptions e LEFT JOIN staff s ON s.id = e.decided_by WHERE e.application_id = $1 ORDER BY e.requested_at DESC LIMIT 1",
        [appId],
      )
    ).rows[0] ?? null;
  const mine = staffId === app.initiator_id;
  const hasJustify = review.items.some((i) => i.kind === "JUSTIFY" && !answers[i.key]);
  const hasFix = review.items.some((i) => i.kind === "FIX");
  const isUh = await holdsRole(q, staffId, "UNIT_HEAD");
  return {
    review,
    runs,
    minutesAfterSubmission: app.submitted_at && first ? Math.max(0, (new Date(first.created_at).getTime() - new Date(app.submitted_at).getTime()) / 60000) : null,
    answers,
    exception,
    canJustify: mine && hasJustify,
    canRequestException: mine && hasFix && app.stage === "INITIATOR_CORRECTION" && exception?.status !== "REQUESTED",
    canDecideException: isUh && exception?.status === "REQUESTED" && ![app.initiator_id, app.assigned_rm_id].includes(staffId),
  };
}
