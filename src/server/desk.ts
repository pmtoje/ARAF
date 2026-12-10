/**
 * Officer desks for the two-level disbursement (Dec 2026): Disbursement Officer 1, Disbursement Officer 2 and the
 * Pre-disbursement Officer. Built only from the officer's own open tasks and their own recorded actions; nothing here
 * says how work was routed (no zones, central team, cities or the other officer's name), for control.
 * Every officer step has a 1-hour SLA: on time under 45 minutes, due soon to 60, over after.
 */
import type { Db } from "./db";
import { lagosDate, lagosParts } from "./time";
import { bankHolidays, cutoffTime, isBusinessDay } from "./domain/cutoff";
import { approvedAmount, dueLabel, invoiceMethod, preSteps, type PreStep } from "./domain/pdo-desk";
import type { AppRow } from "./domain/assignment";

export type Tone = "green" | "amber" | "red" | "grey";
export const SLA_MINUTES = 60;
export const DUE_SOON_MINUTES = 45;

export interface DeskCard {
  appId: string;
  taskId: string;
  ref: string;
  customer: string;
  initials: string;
  product: string;
  amountKobo: number;
  timer: string;
  tone: Tone;
  progress: string;
  note?: string | null;
  lockVersion: number;
}

const minutes = (from: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - new Date(from).getTime()) / 60_000));
export const ageLabel = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`);
export function slaChip(enteredAt: Date, now: Date): { timer: string; tone: Tone } {
  const m = minutes(enteredAt, now);
  if (m >= SLA_MINUTES) return { timer: `${ageLabel(m)} · over SLA`, tone: "red" };
  if (m >= DUE_SOON_MINUTES) return { timer: `${ageLabel(m)} · due soon`, tone: "amber" };
  return { timer: `${ageLabel(m)} · on time`, tone: "green" };
}
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter((w) => /^[A-Za-z]/.test(w))
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "•";

interface TaskApp {
  task_id: string;
  stage: string;
  entered_at: Date;
  app: AppRow & { product_name: string | null; lock_version: number };
}

async function myTasks(q: Db, staffId: string, stages: string[]): Promise<TaskApp[]> {
  const rows = (
    await q.query<{ task_id: string; stage: string; entered_at: Date; app: TaskApp["app"] }>(
      `SELECT t.id AS task_id, t.stage, t.entered_at, to_jsonb(a) || jsonb_build_object('product_name', p.name) AS app
         FROM tasks t JOIN applications a ON a.id = t.application_id LEFT JOIN products p ON p.code = a.product_code
        WHERE t.status = 'OPEN' AND t.assignee_id = $1 AND t.stage = ANY($2::text[])
        ORDER BY t.entered_at`,
      [staffId, stages],
    )
  ).rows;
  return rows;
}

async function card(q: Db, t: TaskApp, now: Date, progress: string, note?: string | null): Promise<DeskCard> {
  const a = t.app;
  const name = a.customer_name ?? "Customer";
  return {
    appId: a.id,
    taskId: t.task_id,
    ref: a.ref,
    customer: name,
    initials: initials(name),
    product: a.product_name ?? a.product_label ?? "Retail",
    amountKobo: await approvedAmount(q, a),
    ...slaChip(t.entered_at, now),
    progress,
    note: note ?? null,
    lockVersion: a.lock_version,
  };
}

const startOfToday = (now: Date) => {
  const p = lagosParts(now);
  return new Date(Date.UTC(p.year, p.month - 1, p.day) - 60 * 60_000); // 00:00 Lagos (UTC+1)
};

export async function cutoffStatus(q: Db, now: Date): Promise<{ label: string; passed: boolean }> {
  const hhmm = await cutoffTime(q);
  const [h, m] = hhmm.split(":").map(Number);
  const p = lagosParts(now);
  const left = h * 60 + m - (p.hour * 60 + p.minute);
  const at = `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
  const closed = !isBusinessDay(p.year, p.month, p.day, await bankHolidays(q));
  if (closed || left <= 0) return { label: `Cut-off ${at} · passed, new work runs next business day`, passed: true };
  return { label: `Cut-off ${at} · ${ageLabel(left)} left`, passed: false };
}

// ------------------------------------------------------------------ Disbursement Officer 1

export async function do1Desk(q: Db, staffId: string, now: Date) {
  const tasks = await myTasks(q, staffId, ["DISBURSEMENT_CHECK", "FINAL_BOOKING_INITIATION"]);
  const initial: DeskCard[] = [];
  const final: DeskCard[] = [];
  const returned: (DeskCard & { reason: string })[] = [];
  for (const t of tasks) {
    if (t.stage === "FINAL_BOOKING_INITIATION") {
      final.push(await card(q, t, now, "Documents verified · initiate the final booking"));
      continue;
    }
    const last = (await q.query<{ status: string; returned_reason: string | null }>("SELECT status, returned_reason FROM disbursement_legs WHERE application_id = $1 AND level = 1 ORDER BY initiated_at DESC LIMIT 1", [t.app.id])).rows[0];
    const c = await card(q, t, now, last?.status === "RETURNED" ? "Returned by Disbursement Officer 2" : "Ready to initiate");
    if (last?.status === "RETURNED") returned.push({ ...c, reason: last.returned_reason ?? "" });
    else initial.push(c);
  }
  const waiting = (
    await q.query<{ ref: string; level: number; initiated_at: Date; app_id: string }>(
      `SELECT a.ref, l.level, l.initiated_at, a.id AS app_id FROM disbursement_legs l JOIN applications a ON a.id = l.application_id
        WHERE l.initiated_by = $1 AND l.status = 'INITIATED' ORDER BY l.initiated_at`,
      [staffId],
    )
  ).rows.map((r) => ({ appId: r.app_id, ref: r.ref, kind: r.level === 1 ? "Initial" : "Final booking", ...slaChip(r.initiated_at, now) }));
  const since = startOfToday(now);
  const today = (await q.query<{ n: number; total: string | null; approved: number; approved_total: string | null }>(
    `SELECT count(*) FILTER (WHERE level = 1)::int AS n, sum(amount_kobo) FILTER (WHERE level = 1) AS total,
            count(*) FILTER (WHERE level = 1 AND status = 'APPROVED')::int AS approved, sum(amount_kobo) FILTER (WHERE level = 1 AND status = 'APPROVED') AS approved_total
       FROM disbursement_legs WHERE initiated_by = $1 AND initiated_at >= $2`,
    [staffId, since],
  )).rows[0];
  const finals = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM disbursement_legs WHERE initiated_by = $1 AND level = 2 AND initiated_at >= $2", [staffId, since])).rows[0].n;
  const all = [...returned, ...initial];
  return {
    initial,
    final,
    returned,
    waiting,
    readyKobo: all.reduce((s, c) => s + c.amountKobo, 0),
    overSla: [...all, ...final].filter((c) => c.tone === "red").length,
    waitingKobo: 0,
    today: { initiated: today.n, initiatedKobo: Number(today.total ?? 0), approved: today.approved, approvedKobo: Number(today.approved_total ?? 0), finals },
  };
}

// ------------------------------------------------------------------ Disbursement Officer 2

export async function do2Desk(q: Db, staffId: string, now: Date) {
  const tasks = await myTasks(q, staffId, ["INITIAL_DISBURSEMENT_APPROVAL", "FINAL_BOOKING_APPROVAL"]);
  const initial: DeskCard[] = [];
  const final: DeskCard[] = [];
  for (const t of tasks) {
    const level = t.stage === "INITIAL_DISBURSEMENT_APPROVAL" ? 1 : 2;
    const l = (await q.query<{ deal_number: string | null; booking: { bookingRef?: string } | null }>("SELECT deal_number, booking FROM disbursement_legs WHERE application_id = $1 AND level = $2 AND status = 'INITIATED' ORDER BY initiated_at DESC LIMIT 1", [t.app.id, level])).rows[0];
    const ref = level === 1 ? l?.deal_number : l?.booking?.bookingRef;
    const c = await card(q, t, now, level === 1 ? `Deal ${ref ?? "—"}` : `Facility ${ref ?? "—"}`);
    (level === 1 ? initial : final).push(c);
  }
  const since = startOfToday(now);
  const stats = (await q.query<{ approved: number; approved_total: string | null; booked: number; avg_min: number | null }>(
    `SELECT count(*) FILTER (WHERE level = 1)::int AS approved, sum(amount_kobo) FILTER (WHERE level = 1) AS approved_total,
            count(*) FILTER (WHERE level = 2)::int AS booked, avg(extract(epoch FROM approved_at - initiated_at) / 60)::float AS avg_min
       FROM disbursement_legs WHERE approved_by = $1 AND approved_at >= $2`,
    [staffId, since],
  )).rows[0];
  const returnedToday = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM disbursement_legs WHERE returned_by = $1 AND returned_at >= $2", [staffId, since])).rows[0].n;
  const recent = (
    await q.query<{ ref: string; level: number; transaction_ref: string | null; app_id: string }>(
      `SELECT a.ref, l.level, l.transaction_ref, a.id AS app_id FROM disbursement_legs l JOIN applications a ON a.id = l.application_id
        WHERE l.approved_by = $1 ORDER BY l.approved_at DESC LIMIT 4`,
      [staffId],
    )
  ).rows;
  return {
    initial,
    final,
    waitingKobo: initial.reduce((s, c) => s + c.amountKobo, 0),
    overSla: [...initial, ...final].filter((c) => c.tone === "red").length,
    today: { approved: stats.approved, approvedKobo: Number(stats.approved_total ?? 0), booked: stats.booked, avgMinutes: stats.avg_min === null ? null : Math.round(stats.avg_min), returned: returnedToday },
    recent: recent.map((r) => ({ appId: r.app_id, ref: r.ref, kind: r.level === 1 ? "Initial" : "Booked", transactionRef: r.transaction_ref })),
  };
}

// ------------------------------------------------------------------ Pre-disbursement Officer

export interface PdoCard extends DeskCard {
  stage: "PRE" | "POST";
  steps: (PreStep | PostStep)[];
  ready: boolean;
}
export interface PostStep {
  key: "ASSET_DELIVERY_FORM" | "TRANSACTION_RECEIPT" | "CHECK";
  label: string;
  done: boolean;
  note: string;
}

export async function pdoDesk(q: Db, staffId: string, now: Date) {
  const tasks = await myTasks(q, staffId, ["PRE_DISBURSEMENT_REVIEW", "PDO_REVIEW"]);
  const pre: PdoCard[] = [];
  const post: PdoCard[] = [];
  let calls = 0;
  let crms = 0;
  let rmOutstanding = 0;
  for (const t of tasks) {
    if (t.stage === "PRE_DISBURSEMENT_REVIEW") {
      const steps = await preSteps(q, t.app);
      const done = steps.filter((s) => s.done).length;
      const ready = done === steps.length;
      if (!steps.find((s) => s.key === "INVOICE")!.done) calls++;
      if (!steps.find((s) => s.key === "CRMS")!.done) crms++;
      const c = await card(q, t, now, ready ? "All steps done · ready for Disbursement Officer 1" : `${done} of ${steps.length} steps done`);
      pre.push({ ...c, stage: "PRE", steps, ready });
    } else {
      const docs = (await q.query<{ category: string; uploaded_at: Date }>(
        "SELECT category, uploaded_at FROM documents WHERE application_id = $1 AND category IN ('ASSET_DELIVERY_FORM','TRANSACTION_RECEIPT') AND scan_status = 'CLEAN' AND superseded_at IS NULL",
        [t.app.id],
      )).rows;
      const due = t.app.post_docs_due_at ? new Date(t.app.post_docs_due_at) : null;
      const late = !!due && due.getTime() < now.getTime();
      const docStep = (key: "ASSET_DELIVERY_FORM" | "TRANSACTION_RECEIPT", label: string): PostStep => {
        const d = docs.find((x) => x.category === key);
        return { key, label, done: !!d, note: d ? "Uploaded" : due ? `${late ? "Was due" : "Due"} ${dueLabel(due, now)} from the RM` : "Waiting for the RM" };
      };
      const steps: PostStep[] = [docStep("ASSET_DELIVERY_FORM", "Asset delivery form"), docStep("TRANSACTION_RECEIPT", "Transaction receipt")];
      const ready = steps.every((s) => s.done);
      steps.push({ key: "CHECK", label: "Your check", done: false, note: ready ? "Both documents in: verify them" : "Waiting for the RM's documents" });
      if (!ready) rmOutstanding++;
      const c = await card(q, t, now, ready ? "Documents in · ready to verify" : "Waiting for the RM");
      const chip = ready ? slaChip(t.entered_at, now) : due ? { timer: `RM ${late ? "overdue" : `due ${dueLabel(due, now)}`}`, tone: (late ? "red" : "amber") as Tone } : { timer: "Waiting for the RM", tone: "grey" as Tone };
      post.push({ ...c, ...chip, stage: "POST", steps, ready });
    }
  }
  const since = startOfToday(now);
  const sent = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE actor_id = $1 AND action = 'PDO_PACK_CLEARED' AND occurred_at >= $2", [staffId, since])).rows[0].n;
  return {
    pre,
    post,
    preKobo: pre.reduce((s, c) => s + c.amountKobo, 0),
    readyForDo1: pre.filter((c) => c.ready).length,
    overSla: [...pre, ...post].filter((c) => c.tone === "red" && c.timer.includes("SLA")).length,
    tiles: { calls, crms, rmOutstanding, sentToday: sent },
  };
}

/** The invoice method for a pre-disbursement request (for the PDO's form). */
export async function pdoInvoiceMethod(q: Db, app: AppRow) {
  return invoiceMethod(q, app);
}

export const today = (now: Date) => lagosDate(now);
