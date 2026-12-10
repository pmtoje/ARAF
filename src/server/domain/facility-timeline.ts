/**
 * Facility Timeline (ARAF 2.0, Phase 0): the single answer to "where is this facility, who has it, what happens
 * next, and why is it taking long?". Built only from recorded facts (tasks, corrections, suspension, service
 * targets, Autopilot jobs and alerts, decisions, documents, payments), so it updates itself whenever a person or
 * the system changes the facility. Nothing here is estimated or invented.
 */
import type { Db } from "../db";
import { TERMINAL_STAGES, stageLabel, type Stage } from "./stages";
import { ROLE_LABELS, type Role } from "./roles";

export interface StageTime {
  stage: string;
  label: string;
  hours: number;
  visits: number;
  open: boolean;
}

export interface FacilityState {
  stage: string;
  stageLabel: string;
  finished: boolean;
  owner: { kind: "PERSON" | "SYSTEM" | "NONE" | "FINISHED"; name: string | null; role: string | null };
  nextAction: string;
  delay: { reason: string; tone: "warn" | "danger" | "info" }[];
  sla: { targetHours: number; elapsedHours: number; remainingHours: number; breached: boolean } | null;
  enteredAt: Date | null;
  stages: StageTime[];
  counts: { approvals: number; exceptions: number; returns: number; documentAmendments: number };
  transactionReferences: { reference: string; event: string; at: Date }[];
  /** Offer letter issued after final approval: generation, delivery, signature or failure. */
  offer: { label: string; tone: "ok" | "info" | "warn" | "danger"; at: Date | null } | null;
}

const h = (ms: number) => Math.max(0, Math.round((ms / 3_600_000) * 10) / 10);

export async function facilityState(q: Db, appId: string, now: Date): Promise<FacilityState | null> {
  const app = (
    await q.query<{ stage: string; approval_policy: string | null; suspended_at: Date | null; suspension_reason: string | null }>(
      "SELECT stage, approval_policy, suspended_at, suspension_reason FROM applications WHERE id = $1",
      [appId],
    )
  ).rows[0];
  if (!app) return null;
  const label = (s: string) => stageLabel(s as Stage, app.approval_policy);
  const finished = (TERMINAL_STAGES as readonly string[]).includes(app.stage);

  const tasks = (
    await q.query<{ stage: string; status: string; entered_at: Date; completed_at: Date | null; assignee_role: string; assignee: string | null; required_action: string }>(
      "SELECT t.stage, t.status, t.entered_at, t.completed_at, t.assignee_role, s.full_name AS assignee, t.required_action FROM tasks t LEFT JOIN staff s ON s.id = t.assignee_id WHERE t.application_id = $1 AND t.status <> 'CANCELLED' ORDER BY t.seq",
      [appId],
    )
  ).rows;
  const open = tasks.find((t) => t.status === "OPEN") ?? null;
  const job = (
    await q.query<{ kind: string; status: string; last_error: string | null; next_run_at: Date }>(
      "SELECT kind, status, last_error, next_run_at FROM autopilot_jobs WHERE application_id = $1 AND status IN ('PENDING','RUNNING','FAILED','DEAD') ORDER BY CASE status WHEN 'DEAD' THEN 0 WHEN 'FAILED' THEN 1 ELSE 2 END, created_at LIMIT 1",
      [appId],
    )
  ).rows[0];

  // Owner and next action.
  let owner: FacilityState["owner"];
  let nextAction: string;
  if (finished) {
    owner = { kind: "FINISHED", name: null, role: null };
    nextAction = app.stage === "COMPLETED" || app.stage === "CLOSED" ? "Nothing further: origination is complete." : `Nothing further: the facility is ${app.stage.toLowerCase()}.`;
  } else if (app.stage === "DRAFT") {
    owner = { kind: "PERSON", name: null, role: "Originator" };
    nextAction = "The originator completes the draft and submits it.";
  } else if (open) {
    owner = open.assignee ? { kind: "PERSON", name: open.assignee, role: ROLE_LABELS[open.assignee_role as Role] ?? open.assignee_role } : { kind: "NONE", name: null, role: ROLE_LABELS[open.assignee_role as Role] ?? open.assignee_role };
    nextAction = open.required_action;
  } else if (job) {
    owner = { kind: "SYSTEM", name: "ARAF Autopilot", role: null };
    nextAction = "An automated task is in progress.";
  } else {
    owner = { kind: "NONE", name: null, role: null };
    nextAction = "No one has been assigned. A Super Admin has been alerted.";
  }

  // Reasons for delay, most serious first.
  const delay: FacilityState["delay"] = [];
  if (app.suspended_at) delay.push({ reason: `Suspended: ${app.suspension_reason ?? "no reason recorded"}.`, tone: "danger" });
  if (job?.status === "DEAD") delay.push({ reason: `An automated task failed after its retries${job.last_error ? ` (${job.last_error.slice(0, 120)})` : ""}. An administrator has been alerted.`, tone: "danger" });
  else if (job?.status === "FAILED") delay.push({ reason: "An automated task failed and will be retried automatically.", tone: "warn" });
  if (open && !open.assignee) delay.push({ reason: "The current task has nobody assigned.", tone: "danger" });
  const correction = (
    await q.query<{ reason: string; name: string; from_stage: string }>(
      "SELECT c.reason, coalesce(s.full_name, 'ARAF Intelligence') AS name, c.from_stage FROM corrections c LEFT JOIN staff s ON s.id = c.requested_by WHERE c.application_id = $1 AND c.resolved_at IS NULL ORDER BY c.created_at DESC LIMIT 1",
      [appId],
    )
  ).rows[0];
  if (correction) delay.push({ reason: `Returned by ${correction.name} at ${label(correction.from_stage)}: ${correction.reason}`, tone: "warn" });

  // Service time for the current task.
  let sla: FacilityState["sla"] = null;
  if (open && !finished) {
    const target = (await q.query<{ target_hours: number }>("SELECT target_hours FROM service_targets WHERE stage = $1", [open.stage])).rows[0]?.target_hours;
    if (target) {
      const elapsed = h(now.getTime() - open.entered_at.getTime());
      sla = { targetHours: target, elapsedHours: elapsed, remainingHours: Math.round((target - elapsed) * 10) / 10, breached: elapsed > target };
      if (sla.breached && !app.suspended_at) delay.push({ reason: `Past the ${target}-hour service time by ${Math.round((elapsed - target) * 10) / 10} hours.`, tone: "danger" });
    }
  }

  // Time spent at each stage, in the order first reached.
  const byStage = new Map<string, StageTime>();
  for (const t of tasks) {
    const end = t.completed_at ?? (t.status === "OPEN" ? now : t.entered_at);
    const cur = byStage.get(t.stage) ?? { stage: t.stage, label: label(t.stage), hours: 0, visits: 0, open: false };
    cur.hours = Math.round((cur.hours + h(end.getTime() - t.entered_at.getTime())) * 10) / 10;
    cur.visits++;
    cur.open = cur.open || t.status === "OPEN";
    byStage.set(t.stage, cur);
  }

  const counts = (
    await q.query<{ approvals: number; exceptions: number; returns: number; amendments: number }>(
      `SELECT (SELECT count(*) FROM decisions WHERE application_id = $1 AND action IN ('APPROVE','RECOMMEND','CONCUR','OKAY') AND invalidated_at IS NULL)::int AS approvals,
              (SELECT count(*) FROM policy_exceptions WHERE application_id = $1)::int + (SELECT count(*) FROM credit_exceptions WHERE application_id = $1)::int AS exceptions,
              (SELECT count(*) FROM corrections WHERE application_id = $1)::int AS returns,
              (SELECT count(*) FROM documents WHERE application_id = $1 AND superseded_at IS NOT NULL)::int AS amendments`,
      [appId],
    )
  ).rows[0];
  const refs = (
    await q.query<{ reference: string; event: string; at: Date }>(
      `SELECT payment_ref AS reference, event_type AS event, recorded_at AS at FROM payment_events WHERE application_id = $1 AND payment_ref IS NOT NULL
       UNION ALL
       SELECT booking_ref, 'BOOKED', booked_at FROM facilities WHERE application_id = $1
       ORDER BY at`,
      [appId],
    )
  ).rows;

  const oi = (
    await q.query<{ check_status: string; send_status: string; signed_at: Date | null; signing_method: string | null; sent_at: Date | null; delivered_at: Date | null; failed_at: Date | null; created_at: Date }>(
      "SELECT i.* FROM offer_issuances i JOIN applications a ON a.id = i.application_id AND a.current_version_id = i.version_id WHERE i.application_id = $1 AND i.superseded_at IS NULL",
      [appId],
    )
  ).rows[0];
  let offer: FacilityState["offer"] = null;
  if (oi) {
    if (oi.signed_at) offer = { label: `Offer letter signed by the customer (${oi.signing_method === "DIGITAL" ? "online" : "paper copy"})`, tone: "ok", at: oi.signed_at };
    else if (oi.check_status === "HELD") offer = { label: "Offer letter held: a check failed, so it was not sent", tone: "danger", at: oi.created_at };
    else if (oi.send_status === "FAILED") offer = { label: "Offer letter e-mail failed", tone: "danger", at: oi.failed_at };
    else if (oi.send_status === "DELIVERED") offer = { label: "Offer letter delivered to the customer; awaiting signature", tone: "info", at: oi.delivered_at };
    else if (oi.send_status === "SENT") offer = { label: "Offer letter sent to the customer; awaiting signature", tone: "info", at: oi.sent_at };
    else if (oi.send_status === "QUEUED") offer = { label: "Offer letter being sent to the customer", tone: "info", at: oi.created_at };
    else offer = { label: "Offer letter generated; not sent yet", tone: "warn", at: oi.created_at };
    if (offer.tone === "danger") delay.push({ reason: `${offer.label}. See Closing documents.`, tone: "danger" });
  }
  return {
    offer,
    stage: app.stage,
    stageLabel: label(app.stage),
    finished,
    owner,
    nextAction,
    delay,
    sla,
    enteredAt: open?.entered_at ?? null,
    stages: [...byStage.values()],
    counts: { approvals: counts.approvals, exceptions: counts.exceptions, returns: counts.returns, documentAmendments: counts.amendments },
    transactionReferences: refs,
  };
}
