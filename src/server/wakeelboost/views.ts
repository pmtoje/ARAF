/**
 * WakeelBoost workspace: a read/navigation/reporting layer over the shared ARAF tables.
 *
 * WakeelBoost cases live in `applications` with workflow = 'WAKEELBOOST', the same documents, tasks,
 * decisions and audit trail as every other request. This module never writes: it scopes and summarises
 * those rows for the dedicated WakeelBoost sidebar section. Opening a case always goes to /requests/[id].
 */
import type { Db } from "../db";
import { activeRoles } from "../domain/access";
import { supervision } from "../domain/org";
import { LEGACY_INITIATOR_ROLES } from "../domain/roles";
import { STAGES, STAGE_LABELS, type Stage } from "../domain/stages";
import { missingRequired } from "../domain/closing-checklist";

export const WB_WORKFLOW = "WAKEELBOOST";

/** Stage groups used by the dashboard, tabs and filters. */
export const WB_GROUPS = {
  draft: ["DRAFT"],
  review: ["BUSINESS_ENDORSEMENT", "MO_HEAD_REVIEW", "CX_CREDIT_REVIEW", "FIRST_CREDIT_REVIEW", "CREDIT_CORRECTION", "SECOND_CREDIT_REVIEW"],
  approval: ["UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"],
  offer: ["OFFER_PREPARATION", "CO3_PACK_REVIEW"],
  disbursement: ["DISBURSEMENT_CHECK", "DISBURSEMENT_CORRECTION", "DISBURSEMENT_BOOKING", "DISBURSEMENT_CONFIRMATION", "DISBURSEMENT_CLOSURE", "COMPLETION", "VENDOR_CONFIRMATION"],
  closed: ["CLOSED", "REJECTED", "COMPLETED", "WITHDRAWN", "EXPIRED"],
} as const satisfies Record<string, readonly string[]>;
export type WbGroup = keyof typeof WB_GROUPS;

export const WB_GROUP_LABELS: Record<WbGroup, string> = {
  draft: "Drafts",
  review: "Business and credit review",
  approval: "Approvals",
  offer: "Offer and pack",
  disbursement: "Disbursement",
  closed: "Closed or declined",
};

export const WB_TERMINAL_STAGES: readonly string[] = WB_GROUPS.closed;
export const WB_TERMINAL_IN = "('CLOSED','REJECTED','COMPLETED','WITHDRAWN','EXPIRED')";

/** Stages at which the closing document checklist is checked. */
export const WB_CHECKLIST_STAGES: readonly string[] = [
  "OFFER_PREPARATION",
  "CO3_PACK_REVIEW",
  "DISBURSEMENT_CHECK",
  "DISBURSEMENT_CORRECTION",
  "DISBURSEMENT_BOOKING",
  "DISBURSEMENT_CONFIRMATION",
  "DISBURSEMENT_CLOSURE",
  "COMPLETION",
  "VENDOR_CONFIRMATION",
];

const REVIEWER_ROLES = [
  "RBE",
  // WakeelBoost merger (Dec 2026): the Unit Head for WakeelBoost is Payments and Collections, not Retail Sales.
  "UNIT_HEAD_PAYMENTS_COLLECTIONS",
  "CREDIT_OFFICER_1",
  "CREDIT_OFFICER_2",
  "CREDIT_OFFICER_3",
  "CREDIT_LEAD_1",
  "CREDIT_LEAD_2",
  "DISBURSEMENT_OFFICER_1",
  "DISBURSEMENT_OFFICER_2",
  "MERCHANT_OFFICER_LEAD",
  "MERCHANT_OFFICER_HEAD",
  "INVOICE_CONFIRMATION_OFFICER",
  "LEGAL_REVIEWER",
  "SHARIAH_REVIEWER",
];

export interface WbAccess {
  admin: boolean;
  /** Divisional Head, Executive View and Reporting Admin: every WakeelBoost case (regional for a scoped reporting admin). */
  oversight: boolean;
  initiator: boolean;
  reviewer: boolean;
  reports: boolean;
  settings: boolean;
  /** True when any region limitation applies to an oversight role. */
  all: boolean;
  regions: string[] | null;
  any: boolean;
}

/** Which WakeelBoost areas this person can open (drives navigation and page guards). */
export async function wakeelboostAccess(q: Db, staffId: string): Promise<WbAccess> {
  const roles = await activeRoles(q, staffId);
  const held = new Set<string>(roles.map((r) => r.role));
  const admin = held.has("SUPER_ADMIN");
  const reporting = roles.filter((r) => r.role === "REPORTING_ADMIN");
  const oversight = admin || held.has("DIVISIONAL_HEAD") || held.has("UNIT_HEAD_PAYMENTS_COLLECTIONS") || held.has("EXECUTIVE_VIEW") || reporting.length > 0;
  const regions = reporting.length && reporting.every((r) => !!r.region) ? [...new Set(reporting.map((r) => r.region!))] : null;
  const initiator = LEGACY_INITIATOR_ROLES.some((r) => held.has(r));
  const reviewer = REVIEWER_ROLES.some((r) => held.has(r));
  return {
    admin,
    oversight,
    initiator,
    reviewer,
    reports: oversight,
    settings: admin,
    all: oversight,
    regions: oversight && reporting.length && !admin && !held.has("DIVISIONAL_HEAD") && !held.has("EXECUTIVE_VIEW") ? regions : null,
    any: oversight || initiator || reviewer,
  };
}

/**
 * The row-level WHERE clause for WakeelBoost cases. It mirrors caseAccess():
 *   - Super Admin / oversight: every case (regional reporting admins are limited to their states);
 *   - initiator: their own cases;
 *   - officer: cases they were assigned, decided, routed or supervised;
 *   - Legal / Shariah closure recipient: cases whose closure pack reached their group.
 */
export async function scopeWhere(q: Db, staffId: string, access: WbAccess): Promise<{ where: string; params: unknown[] }> {
  const params: unknown[] = [];
  const parts = [`a.workflow = '${WB_WORKFLOW}'`];
  if (access.all) {
    if (access.regions) {
      params.push(access.regions);
      parts.push(`a.region = ANY($${params.length}::text[])`);
    }
    return { where: parts.join(" AND "), params };
  }
  params.push(staffId);
  const me = `$${params.length}`;
  const sv = await supervision(q, staffId);
  const clauses = [
    `a.initiator_id = ${me}`,
    `EXISTS (SELECT 1 FROM tasks t WHERE t.application_id = a.id AND t.assignee_id = ${me})`,
    `EXISTS (SELECT 1 FROM decisions d WHERE d.application_id = a.id AND d.actor_id = ${me})`,
    `EXISTS (SELECT 1 FROM assignment_changes ac JOIN tasks tc ON tc.id = ac.task_id WHERE tc.application_id = a.id AND (ac.to_staff_id = ${me} OR ac.from_staff_id = ${me}))`,
    `a.selected_rbe_id = ${me}`,
    `a.routing_unit_head_id = ${me}`,
  ];
  const supervised: string[] = [];
  if (sv.staffIds.length) {
    params.push(sv.staffIds);
    supervised.push(`(a.initiator_id = ANY($${params.length}::uuid[]) OR a.assigned_rm_id = ANY($${params.length}::uuid[]))`);
  }
  if (sv.teams.length) {
    params.push(sv.teams);
    supervised.push(`a.team = ANY($${params.length}::text[])`);
  }
  if (sv.regions.length) {
    params.push(sv.regions);
    supervised.push(`(a.region = ANY($${params.length}::text[]) OR EXISTS (SELECT 1 FROM staff si WHERE si.id = a.initiator_id AND si.region = ANY($${params.length}::text[])))`);
  }
  if (supervised.length) clauses.push(`(a.stage <> 'DRAFT' AND (${supervised.join(" OR ")}))`);
  params.push(staffId);
  clauses.push(
    `(EXISTS (SELECT 1 FROM role_assignments ra WHERE ra.staff_id = $${params.length} AND ra.active AND ra.role IN ('LEGAL_REVIEWER','SHARIAH_REVIEWER'))
      AND EXISTS (SELECT 1 FROM closure_events c JOIN staff sc ON sc.id = $${params.length} JOIN recipient_group_members m ON m.email = sc.email
        WHERE c.application_id = a.id AND ((m.group_code = 'LEGAL' AND 'LEGAL' = ANY(c.groups)) OR (m.group_code = 'SHARIAH' AND 'SHARIAH' = ANY(c.groups)))))`,
  );
  parts.push(`(${clauses.join(" OR ")})`);
  return { where: parts.join(" AND "), params };
}

/** Count of open (not draft, not terminal) WakeelBoost cases in scope, for the sidebar badge. */
export async function wakeelboostOpenCount(q: Db, staffId: string, access?: WbAccess): Promise<number> {
  const a = access ?? (await wakeelboostAccess(q, staffId));
  if (!a.any) return 0;
  const { where, params } = await scopeWhere(q, staffId, a);
  const r = await q.query<{ n: string }>(`SELECT count(*) AS n FROM applications a WHERE ${where} AND a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN}`, params);
  return Number(r.rows[0]?.n ?? 0);
}

/** Open tasks assigned to this person for WakeelBoost cases (sidebar badge). */
export async function wakeelboostQueueCount(q: Db, staffId: string): Promise<number> {
  const r = await q.query<{ n: string }>("SELECT count(*) AS n FROM tasks t JOIN applications a ON a.id = t.application_id WHERE t.status = 'OPEN' AND t.assignee_id = $1 AND a.workflow = $2", [
    staffId,
    WB_WORKFLOW,
  ]);
  return Number(r.rows[0]?.n ?? 0);
}

export interface WbOpenTask {
  task_id: string;
  application_id: string;
  ref: string;
  customer_name: string | null;
  requested_amount_kobo: string | null;
  stage: Stage;
  assignee_role: string;
  assignee_name: string | null;
  entered_at: Date;
  required_action: string;
  waiting_secs: number;
  target_hours: number | null;
}

/** Open WakeelBoost tasks in a person's scope, oldest first. Used by the WB queue and oversight pages. */
export async function wbOpenTasks(q: Db, staffId: string, access: WbAccess, opts: { mine?: boolean; stage?: string | null; limit?: number } = {}): Promise<WbOpenTask[]> {
  const { where, params } = await scopeWhere(q, staffId, access);
  const conditions = [where, "t.status = 'OPEN'"];
  const args = [...params];
  if (opts.mine) {
    args.push(staffId);
    conditions.push(`t.assignee_id = $${args.length}`);
  }
  if (opts.stage) {
    args.push(opts.stage);
    conditions.push(`t.stage = $${args.length}`);
  }
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  return (
    await q.query<WbOpenTask>(
      `SELECT t.id AS task_id, t.application_id, a.ref, a.customer_name, a.requested_amount_kobo::text AS requested_amount_kobo,
              t.stage, t.assignee_role, s.full_name AS assignee_name, t.entered_at, t.required_action,
              extract(epoch FROM (now() - t.entered_at))::float8 AS waiting_secs, st.target_hours
         FROM tasks t JOIN applications a ON a.id = t.application_id
         LEFT JOIN staff s ON s.id = t.assignee_id
         LEFT JOIN service_targets st ON st.stage = t.stage
        WHERE ${conditions.join(" AND ")}
        ORDER BY t.entered_at ASC
        LIMIT ${limit}`,
      args,
    )
  ).rows;
}

export interface WbCaseRow {
  id: string;
  ref: string;
  customer_name: string | null;
  amount_kobo: string | null;
  stage: Stage;
  status: string;
  product_label: string | null;
  workflow: string;
  region: string | null;
  initiator_id: string;
  initiator_name: string;
  created_at: Date;
  submitted_at: Date | null;
  updated_at: Date;
  disbursed_at: Date | null;
  closed_at: Date | null;
  rejected_at: Date | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_role: string | null;
  assigned_at: Date | null;
  stage_since: Date | null;
  document_count: number;
  last_document_at: Date | null;
  disbursed_kobo: string | null;
}

const CASE_SELECT = `SELECT a.id, a.ref, a.customer_name, a.requested_amount_kobo::text AS amount_kobo,
        a.stage, a.status, a.product_label, a.workflow, a.region, a.initiator_id,
        a.created_at, a.submitted_at, a.updated_at, a.disbursed_at, a.closed_at, a.rejected_at,
        i.full_name AS initiator_name,
        t.assignee_id AS owner_id, s.full_name AS owner_name, t.assignee_role AS owner_role, t.assigned_at, t.entered_at AS stage_since,
        (SELECT count(*)::int FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED') AS document_count,
        (SELECT max(d.uploaded_at) FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED') AS last_document_at,
        (SELECT d.amount_kobo::text FROM disbursements d WHERE d.application_id = a.id) AS disbursed_kobo
   FROM applications a
   JOIN staff i ON i.id = a.initiator_id
   LEFT JOIN tasks t ON t.application_id = a.id AND t.status = 'OPEN'
   LEFT JOIN staff s ON s.id = t.assignee_id`;

const CASE_FROM = `FROM applications a
   JOIN staff i ON i.id = a.initiator_id
   LEFT JOIN tasks t ON t.application_id = a.id AND t.status = 'OPEN'
   LEFT JOIN staff s ON s.id = t.assignee_id`;

export interface WbCaseFilters {
  q?: string | null;
  group?: string | null;
  stage?: string | null;
  status?: string | null;
  initiator?: string | null;
  assignee?: string | null;
  sort?: string | null;
  dir?: string | null;
  page?: number;
  pageSize?: number;
}

const CASE_SORTS: Record<string, string> = {
  updated: "a.updated_at",
  amount: "a.requested_amount_kobo",
  ref: "a.ref",
  stage: "a.stage",
  submitted: "a.submitted_at",
  customer: "a.customer_name",
};

function caseFilterWhere(base: string, params: unknown[], f: WbCaseFilters): string {
  const where = [base];
  const q = f.q?.trim();
  if (q) {
    params.push(`%${q}%`);
    where.push(`(a.ref ILIKE $${params.length} OR coalesce(a.customer_name,'') ILIKE $${params.length} OR i.full_name ILIKE $${params.length})`);
  }
  const group = f.group && f.group in WB_GROUPS ? (f.group as WbGroup) : null;
  if (group) {
    params.push([...WB_GROUPS[group]]);
    where.push(`a.stage = ANY($${params.length}::text[])`);
  }
  if (f.stage) {
    params.push(f.stage);
    where.push(`a.stage = $${params.length}`);
  }
  if (f.status) {
    params.push(f.status);
    where.push(`a.status = $${params.length}`);
  }
  if (f.initiator && /^[0-9a-f-]{36}$/i.test(f.initiator)) {
    params.push(f.initiator);
    where.push(`a.initiator_id = $${params.length}::uuid`);
  }
  if (f.assignee === "unassigned") {
    where.push(`(t.id IS NOT NULL AND t.assignee_id IS NULL)`);
  } else if (f.assignee && /^[0-9a-f-]{36}$/i.test(f.assignee)) {
    params.push(f.assignee);
    where.push(`t.assignee_id = $${params.length}::uuid`);
  }
  return where.join(" AND ");
}

export interface WbCaseList {
  rows: WbCaseRow[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
}

export async function wbCases(q: Db, staffId: string, access: WbAccess, f: WbCaseFilters = {}): Promise<WbCaseList> {
  const scope = await scopeWhere(q, staffId, access);
  const params = [...scope.params];
  const where = caseFilterWhere(scope.where, params, f);
  const totalRow = await q.query<{ n: string }>(`SELECT count(*) AS n ${CASE_FROM} WHERE ${where}`, params);
  const total = Number(totalRow.rows[0]?.n ?? 0);
  const pageSize = Math.min(Math.max(f.pageSize ?? 25, 5), 5000);
  const page = Math.max(f.page ?? 1, 1);
  const sortCol = CASE_SORTS[f.sort ?? "updated"] ?? CASE_SORTS.updated;
  const dir = f.dir === "asc" ? "ASC" : "DESC";
  const rows = (
    await q.query<WbCaseRow>(`${CASE_SELECT} WHERE ${where} ORDER BY ${sortCol} ${dir} NULLS LAST, a.ref DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params)
  ).rows;
  return { rows, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

export interface WbFacets {
  initiators: { id: string; name: string }[];
  assignees: { id: string; name: string }[];
}

export async function wbFacets(q: Db, staffId: string, access: WbAccess): Promise<WbFacets> {
  const { where, params } = await scopeWhere(q, staffId, access);
  const initiators = (
    await q.query<{ id: string; name: string }>(
      `SELECT DISTINCT a.initiator_id AS id, i.full_name AS name FROM applications a JOIN staff i ON i.id = a.initiator_id WHERE ${where} ORDER BY i.full_name LIMIT 300`,
      params,
    )
  ).rows;
  const assignees = (
    await q.query<{ id: string; name: string }>(
      `SELECT DISTINCT t.assignee_id AS id, s.full_name AS name FROM applications a JOIN tasks t ON t.application_id = a.id AND t.status = 'OPEN' JOIN staff s ON s.id = t.assignee_id WHERE ${where} ORDER BY s.full_name LIMIT 300`,
      params,
    )
  ).rows;
  return { initiators, assignees };
}

export interface WbStageCount {
  stage: string;
  label: string;
  count: number;
  amountKobo: string;
}

async function stageCounts(q: Db, where: string, params: unknown[]): Promise<WbStageCount[]> {
  const rows = (
    await q.query<{ stage: string; n: number; amount: string }>(`SELECT a.stage, count(*)::int AS n, coalesce(sum(a.requested_amount_kobo),0)::text AS amount FROM applications a WHERE ${where} GROUP BY a.stage`, params)
  ).rows;
  const labels = STAGE_LABELS as Record<string, string>;
  const by = new Map(rows.map((r) => [r.stage, r]));
  const ordered: WbStageCount[] = [];
  for (const s of STAGES) {
    const r = by.get(s);
    if (!r) continue;
    ordered.push({ stage: s, label: labels[s] ?? s, count: r.n, amountKobo: r.amount });
    by.delete(s);
  }
  // Stages present in the data but not in this build's STAGES (for example a workflow stage added on another
  // branch) are still reported rather than silently dropped.
  for (const [s, r] of by) {
    ordered.push({ stage: s, label: labels[s] ?? s.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()), count: r.n, amountKobo: r.amount });
  }
  return ordered;
}

export function groupTotals(byStage: WbStageCount[]): Record<WbGroup, number> {
  const out = Object.fromEntries(Object.keys(WB_GROUPS).map((k) => [k, 0])) as Record<WbGroup, number>;
  for (const s of byStage) for (const [g, stages] of Object.entries(WB_GROUPS) as [WbGroup, readonly string[]][]) if (stages.includes(s.stage)) out[g] += s.count;
  return out;
}

export interface WbOverview {
  totals: {
    total: number;
    drafts: number;
    in_progress: number;
    submitted: number;
    amount_in_progress: string;
    awaiting_correction: number;
    over_seven_days: number;
  };
  groups: Record<WbGroup, number>;
  byStage: WbStageCount[];
  recent: WbCaseRow[];
}

export async function wbOverview(q: Db, staffId: string, access: WbAccess): Promise<WbOverview> {
  const { where, params } = await scopeWhere(q, staffId, access);
  const totals = (
    await q.query<WbOverview["totals"]>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE a.stage = 'DRAFT')::int AS drafts,
              count(*) FILTER (WHERE a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN})::int AS in_progress,
              count(*) FILTER (WHERE a.submitted_at IS NOT NULL)::int AS submitted,
              coalesce(sum(a.requested_amount_kobo) FILTER (WHERE a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN}),0)::text AS amount_in_progress,
              count(*) FILTER (WHERE a.stage IN ('INITIATOR_CORRECTION','CREDIT_CORRECTION','DISBURSEMENT_CORRECTION','AMOUNT_CONFIRMATION'))::int AS awaiting_correction,
              count(*) FILTER (WHERE a.stage NOT IN ${WB_TERMINAL_IN}
                AND EXISTS (SELECT 1 FROM tasks t WHERE t.application_id = a.id AND t.status = 'OPEN' AND t.entered_at < now() - interval '7 days'))::int AS over_seven_days
         FROM applications a WHERE ${where}`,
      params,
    )
  ).rows[0];
  const byStage = await stageCounts(q, where, params);
  const recent = (await q.query<WbCaseRow>(`${CASE_SELECT} WHERE ${where} ORDER BY a.updated_at DESC LIMIT 8`, params)).rows;
  return { totals, groups: groupTotals(byStage), byStage, recent };
}

export interface WbDocRow {
  id: string;
  ref: string;
  customer_name: string | null;
  amount_kobo: string | null;
  stage: Stage;
  stage_label: string;
  status: string;
  initiator_name: string;
  document_count: number;
  last_document_at: Date | null;
  outstanding: string[];
  checklist_stage: boolean;
  owner_name: string | null;
}

export interface WbDocumentsReport {
  rows: WbDocRow[];
  categories: { category: string; count: number }[];
  totals: { cases: number; with_documents: number; without_documents: number; documents: number; outstanding_cases: number; outstanding_items: number };
}

export interface WbDocumentFilters {
  q?: string | null;
  only?: string | null;
}

export async function wbDocuments(q: Db, staffId: string, access: WbAccess, f: WbDocumentFilters = {}): Promise<WbDocumentsReport> {
  const scope = await scopeWhere(q, staffId, access);
  const params = [...scope.params];
  let where = scope.where;
  const qtext = f.q?.trim();
  if (qtext) {
    params.push(`%${qtext}%`);
    where += ` AND (a.ref ILIKE $${params.length} OR coalesce(a.customer_name,'') ILIKE $${params.length} OR i.full_name ILIKE $${params.length})`;
  }
  const list = (
    await q.query<{
      id: string;
      ref: string;
      customer_name: string | null;
      amount_kobo: string | null;
      stage: Stage;
      status: string;
      workflow: string;
      product_code: string | null;
      customer_profile: string | null;
      initiator_name: string;
      owner_name: string | null;
      document_count: number;
      last_document_at: Date | null;
    }>(
      `SELECT a.id, a.ref, a.customer_name, a.requested_amount_kobo::text AS amount_kobo, a.stage, a.status,
              a.workflow, a.product_code, a.customer_profile, i.full_name AS initiator_name, s.full_name AS owner_name,
              (SELECT count(*)::int FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED') AS document_count,
              (SELECT max(d.uploaded_at) FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED') AS last_document_at
         FROM applications a
         JOIN staff i ON i.id = a.initiator_id
         LEFT JOIN tasks t ON t.application_id = a.id AND t.status = 'OPEN'
         LEFT JOIN staff s ON s.id = t.assignee_id
        WHERE ${where}
        ORDER BY a.updated_at DESC
        LIMIT 300`,
      params,
    )
  ).rows;

  const rows: WbDocRow[] = [];
  for (const r of list) {
    const checklistStage = WB_CHECKLIST_STAGES.includes(r.stage);
    const outstanding = checklistStage ? await missingRequired(q, { id: r.id, workflow: r.workflow, product_code: r.product_code, customer_profile: r.customer_profile }) : [];
    rows.push({
      id: r.id,
      ref: r.ref,
      customer_name: r.customer_name,
      amount_kobo: r.amount_kobo,
      stage: r.stage,
      stage_label: STAGE_LABELS[r.stage] ?? r.stage,
      status: r.status,
      initiator_name: r.initiator_name,
      document_count: r.document_count,
      last_document_at: r.last_document_at,
      outstanding,
      checklist_stage: checklistStage,
      owner_name: r.owner_name,
    });
  }
  const only = f.only === "outstanding" || f.only === "none" ? f.only : null;
  const filtered = only === "outstanding" ? rows.filter((r) => r.outstanding.length > 0) : only === "none" ? rows.filter((r) => r.document_count === 0) : rows;

  const totals = (
    await q.query<WbDocumentsReport["totals"]>(
      `SELECT count(*)::int AS cases,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED'))::int AS with_documents,
              count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED'))::int AS without_documents,
              coalesce(sum((SELECT count(*) FROM documents d WHERE d.application_id = a.id AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED')),0)::int AS documents,
              0::int AS outstanding_cases,
              0::int AS outstanding_items
         FROM applications a
         JOIN staff i ON i.id = a.initiator_id
        WHERE ${where}`,
      params,
    )
  ).rows[0];
  const categories = (
    await q.query<{ category: string; count: number }>(
      `SELECT d.category, count(*)::int AS count
         FROM documents d JOIN applications a ON a.id = d.application_id JOIN staff i ON i.id = a.initiator_id
        WHERE ${where} AND d.purged_at IS NULL AND d.superseded_at IS NULL AND d.scan_status <> 'REJECTED'
        GROUP BY d.category ORDER BY count DESC`,
      params,
    )
  ).rows;
  totals.outstanding_cases = rows.filter((r) => r.outstanding.length > 0).length;
  totals.outstanding_items = rows.reduce((s, r) => s + r.outstanding.length, 0);
  return { rows: filtered, categories, totals };
}

export interface WbReport {
  sinceDays: number;
  totals: {
    created: number;
    submitted: number;
    completed: number;
    rejected: number;
    open_now: number;
    amount_in_progress: string;
    disbursed_kobo: string;
    avg_days_to_disbursement: number | null;
  };
  byStage: WbStageCount[];
  byInitiator: { id: string; name: string; total: number; open: number; completed: number; rejected: number; open_kobo: string; total_kobo: string }[];
  aging: { bucket: string; count: number }[];
}

export async function wbReport(q: Db, staffId: string, access: WbAccess, opts: { sinceDays?: number; now?: Date } = {}): Promise<WbReport> {
  const now = opts.now ?? new Date();
  const sinceDays = Math.max(0, Math.min(3650, Math.trunc(opts.sinceDays ?? 30)));
  const since = sinceDays === 0 ? new Date(0) : new Date(now.getTime() - sinceDays * 86_400_000);
  const { where, params } = await scopeWhere(q, staffId, access);
  const reportParams = [...params, since];
  const sinceRef = `$${reportParams.length}`;
  const totals = (
    await q.query<WbReport["totals"]>(
      `SELECT count(*) FILTER (WHERE a.created_at >= ${sinceRef}::timestamptz)::int AS created,
              count(*) FILTER (WHERE a.submitted_at >= ${sinceRef}::timestamptz)::int AS submitted,
              count(*) FILTER (WHERE a.closed_at >= ${sinceRef}::timestamptz OR a.completed_at >= ${sinceRef}::timestamptz)::int AS completed,
              count(*) FILTER (WHERE a.rejected_at >= ${sinceRef}::timestamptz)::int AS rejected,
              count(*) FILTER (WHERE a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN})::int AS open_now,
              coalesce(sum(a.requested_amount_kobo) FILTER (WHERE a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN}),0)::text AS amount_in_progress,
              coalesce(sum(d.amount_kobo) FILTER (WHERE d.disbursed_on >= ${sinceRef}::date),0)::text AS disbursed_kobo,
              round(avg(extract(epoch FROM (a.disbursed_at - a.submitted_at)) / 86400) FILTER (WHERE a.disbursed_at IS NOT NULL AND a.submitted_at IS NOT NULL AND a.disbursed_at >= ${sinceRef}::timestamptz), 1)::float8 AS avg_days_to_disbursement
         FROM applications a LEFT JOIN disbursements d ON d.application_id = a.id
        WHERE ${where}`,
      reportParams,
    )
  ).rows[0];
  const byStage = await stageCounts(q, where, params);
  const byInitiator = (
    await q.query<WbReport["byInitiator"][number]>(
      `SELECT a.initiator_id AS id, i.full_name AS name, count(*)::int AS total,
              count(*) FILTER (WHERE a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN})::int AS open,
              count(*) FILTER (WHERE a.stage IN ('CLOSED','COMPLETED'))::int AS completed,
              count(*) FILTER (WHERE a.stage = 'REJECTED')::int AS rejected,
              coalesce(sum(a.requested_amount_kobo) FILTER (WHERE a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN}),0)::text AS open_kobo,
              coalesce(sum(a.requested_amount_kobo),0)::text AS total_kobo
         FROM applications a JOIN staff i ON i.id = a.initiator_id
        WHERE ${where}
        GROUP BY a.initiator_id, i.full_name
        ORDER BY count(*) DESC, i.full_name
        LIMIT 50`,
      params,
    )
  ).rows;
  const agingRows = (
    await q.query<{ bucket: string; count: number }>(
      `WITH open_cases AS (
         SELECT a.id, coalesce((SELECT min(t.entered_at) FROM tasks t WHERE t.application_id = a.id AND t.status = 'OPEN'), a.updated_at) AS since
           FROM applications a WHERE ${where} AND a.stage <> 'DRAFT' AND a.stage NOT IN ${WB_TERMINAL_IN}
       )
       SELECT CASE
                WHEN now() - since <= interval '7 days' THEN '0-7 days'
                WHEN now() - since <= interval '14 days' THEN '8-14 days'
                WHEN now() - since <= interval '30 days' THEN '15-30 days'
                ELSE 'Over 30 days'
              END AS bucket,
              count(*)::int AS count
         FROM open_cases GROUP BY 1`,
      params,
    )
  ).rows;
  const order = ["0-7 days", "8-14 days", "15-30 days", "Over 30 days"];
  const aging = order.map((bucket) => ({ bucket, count: agingRows.find((r) => r.bucket === bucket)?.count ?? 0 }));
  return { sinceDays, totals, byStage, byInitiator, aging };
}
