import type { Db, Tx } from "../db";
import { withTx, db } from "../db";
import type { Ctx } from "../context";
import { audit, auditOutsideTx } from "../audit";
import { config } from "../config";
import { DomainError, conflict, forbidden, invalid, notFound } from "../errors";
import { revokeAllSessions } from "../auth/session";
import { holdsRole } from "./access";
import { type AppRow, type AssignmentSpec, type EligibleStaff, assignmentSpec, chooseAssignee, eligibleStaff, notifyAdminsUnassigned, notifyAssignment, refreshInitiatorScope, STAGE_REVIEWER_COLUMN } from "./assignment";
import { notifyExceptionReviewer } from "./credit-exception";
import { notify } from "./notifications";
import { REGION_REQUIRED_ROLES, SINGLE_HOLDER_ROLES, isRegion, isRole, normaliseNigerianState, type Role } from "./roles";
import type { Stage } from "./stages";
import { validateTemplate, DOCX_MIME } from "./offer";
import { assertDocx, validateDocxTemplate } from "./offer-docx";
import type { ApplicantType } from "./application-data";
import { objectStore } from "../storage";
import { randomUUID } from "node:crypto";
import { readSpreadsheet } from "./directory";

async function requireSuperAdmin(tx: Tx, ctx: Ctx) {
  if (!ctx.actor || !(await holdsRole(tx, ctx.actor.staffId, "SUPER_ADMIN"))) throw forbidden("Super Admin access is required.");
}

/** Wrap admin operations so denied attempts are audited even though the transaction rolls back. */
async function adminOp<T>(ctx: Ctx, action: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await withTx(async (tx) => {
      await requireSuperAdmin(tx, ctx);
      return fn(tx);
    });
  } catch (e) {
    if (e instanceof DomainError && e.code === "FORBIDDEN") await auditOutsideTx(ctx, { action, outcome: "DENIED", reason: e.message });
    throw e;
  }
}

export function isStaffDomain(email: string) {
  return email.toLowerCase().endsWith(`@${config.staffEmailDomain}`);
}

/** Validate an internal address against the configured bank directory (allowlist). */
export async function directoryEntry(q: Db, email: string) {
  return (await q.query<{ email: string; full_name: string; is_group_mailbox: boolean; active: boolean }>("SELECT * FROM bank_directory WHERE email = $1", [email.toLowerCase()])).rows[0] ?? null;
}

/**
 * Provision one staff member (Super Admin) and, optionally, grant a role on the spot. With `addToDirectory`, an
 * @altbank.ng address not yet in the bank directory is added to it (audited) instead of being refused.
 */
export async function provisionStaff(ctx: Ctx, p: { email: string; fullName: string; region?: string | null; regions?: string[] | null; businessUnit?: string | null; role?: string | null; team?: string | null; addToDirectory?: boolean }) {
  return adminOp(ctx, "STAFF_PROVISIONED", async (tx) => {
    const email = p.email.trim().toLowerCase();
    if (!isStaffDomain(email) || !/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(email)) throw invalid(`Staff must use a verified @${config.staffEmailDomain} email.`, { email: "Invalid email." });
    if (p.fullName.trim().length < 3) throw invalid("Enter the staff member's full name.", { fullName: "Enter the full name." });
    let dir = await directoryEntry(tx, email);
    if (!dir && p.addToDirectory) {
      await tx.query("INSERT INTO bank_directory (email, full_name, source, updated_at) VALUES ($1,$2,'staff-manual-add',$3) ON CONFLICT (email) DO NOTHING", [email, p.fullName.trim(), ctx.now]);
      await audit(tx, ctx, { action: "DIRECTORY_ENTRY_ADDED", actorRole: "SUPER_ADMIN", details: { email, source: "staff-manual-add" } });
      dir = await directoryEntry(tx, email);
    }
    if (!dir) throw invalid("This email is not in the bank directory.", { email: "Not found in the bank directory." });
    if (!dir.active) throw invalid("This email is marked inactive in the bank directory.", { email: "Inactive in the bank directory." });
    if (dir.is_group_mailbox) throw invalid("Group mailboxes cannot be provisioned as staff.", { email: "Group mailbox." });
    const regions = [...new Set((p.regions ?? []).map((r) => r.trim()).filter(Boolean))];
    const region = p.region?.trim() || regions[0] || null;
    if (region && !isRegion(region)) throw invalid("Unknown state.", { region: "Unknown state." });
    for (const r of regions) if (!isRegion(r)) throw invalid(`Unknown state: ${r}.`, { region: "Unknown state." });
    if (p.role && !isRole(p.role)) throw invalid("Unknown role.", { role: "Unknown role." });
    const exists = await tx.query("SELECT 1 FROM staff WHERE email = $1", [email]);
    if (exists.rowCount) throw conflict("This person is already on the staff list. Open them in the list below to change their role.");
    const r = await tx.query<{ id: string }>(
      `INSERT INTO staff (email, full_name, region, business_unit, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING id`,
      [email, p.fullName.trim() || dir.full_name, region, p.businessUnit?.trim() || null, ctx.actor!.staffId, ctx.now],
    );
    if (p.role) {
      await grantRoleInTx(tx, ctx, { staffId: r.rows[0].id, role: p.role, region, regions, businessUnit: p.businessUnit ?? null, team: p.team ?? null });
    }
    await audit(tx, ctx, { action: "STAFF_PROVISIONED", actorRole: "SUPER_ADMIN", details: { staffId: r.rows[0].id, email, region, regions, role: p.role ?? null } });
    return r.rows[0].id;
  });
}

/** Correct a staff member's name, state or business unit. Role scopes are changed separately on each role. */
export async function updateStaff(ctx: Ctx, p: { staffId: string; fullName: string; region?: string | null; businessUnit?: string | null }) {
  return adminOp(ctx, "STAFF_UPDATED", async (tx) => {
    const current = (
      await tx.query<{ full_name: string; region: string | null; business_unit: string | null }>(
        "SELECT full_name, region, business_unit FROM staff WHERE id = $1 FOR UPDATE",
        [p.staffId],
      )
    ).rows[0];
    if (!current) throw notFound();
    const fullName = p.fullName.trim();
    if (fullName.length < 3) throw invalid("Enter the staff member's full name.", { fullName: "Enter the full name." });
    const region = p.region?.trim() || null;
    if (region && !isRegion(region)) throw invalid("Unknown state.", { region: "Unknown state." });
    const businessUnit = (p.businessUnit ?? "").trim().slice(0, 80) || null;
    await tx.query("UPDATE staff SET full_name = $2, region = $3, business_unit = $4, updated_at = $5 WHERE id = $1", [p.staffId, fullName, region, businessUnit, ctx.now]);
    await audit(tx, ctx, { action: "STAFF_UPDATED", actorRole: "SUPER_ADMIN", details: { staffId: p.staffId, before: current, after: { fullName, region, businessUnit } } });
  });
}

export async function setStaffStatus(ctx: Ctx, staffId: string, status: "ACTIVE" | "SUSPENDED") {
  return adminOp(ctx, "STAFF_STATUS_CHANGED", async (tx) => {
    if (staffId === ctx.actor!.staffId) throw forbidden("You cannot change your own status.");
    const r = await tx.query("UPDATE staff SET status = $2, updated_at = $3 WHERE id = $1 RETURNING id", [staffId, status, ctx.now]);
    if (!r.rowCount) throw notFound();
    if (status === "SUSPENDED") {
      await revokeAllSessions(tx, ctx, staffId, "STAFF_SUSPENDED");
      await unassignOpenTasks(tx, ctx, staffId, null);
    }
    await audit(tx, ctx, { action: "STAFF_STATUS_CHANGED", actorRole: "SUPER_ADMIN", details: { staffId, status } });
  });
}

async function grantRoleInTx(tx: Tx, ctx: Ctx, p: { staffId: string; role: string; region?: string | null; regions?: string[] | null; businessUnit?: string | null; team?: string | null }) {
  if (!isRole(p.role)) throw invalid("Unknown role.");
  if (p.staffId === ctx.actor!.staffId) throw forbidden("Super Admins cannot change their own role assignments.");
  const staff = (await tx.query("SELECT * FROM staff WHERE id = $1 FOR UPDATE", [p.staffId])).rows[0];
  if (!staff) throw notFound();
  if (staff.status !== "ACTIVE") throw invalid("Reactivate the staff member before assigning roles.");
  const requested = [...new Set((p.regions ?? []).map((x) => x.trim()).filter(Boolean))];
  const region = p.region?.trim() || requested[0] || staff.region || null;
  const regions = [...new Set(requested.length ? requested : region ? [region] : [])];
  if (REGION_REQUIRED_ROLES.includes(p.role) && !region) throw invalid("This role requires a state.", { region: "Required." });
  for (const r of regions) if (!isRegion(r)) throw invalid(`Unknown state: ${r}.`, { region: "Unknown state." });
  const team = (p.team ?? "").trim().toUpperCase() || null;
  const businessUnit = p.businessUnit?.trim() || staff.business_unit || null;
  if (team && !/^[A-Z0-9][A-Z0-9 _-]{1,40}$/.test(team)) throw invalid("Team codes use letters, digits, spaces, - or _.", { team: "Invalid team." });
  // A Team Lead with no team covers every Relationship Manager in their states (Team Lead coverage, Dec 2026).
  if (p.role === "RM" && !team) throw invalid("Relationship Managers need a team so requests can be routed to the right Team Lead.", { team: "Team required." });
  if (SINGLE_HOLDER_ROLES.includes(p.role)) {
    const holder = await tx.query("SELECT staff_id FROM role_assignments WHERE role = $1 AND active FOR UPDATE", [p.role]);
    if (holder.rowCount) throw conflict("This position already has an active holder. Revoke it first.");
  }
  if (p.role === "LEGAL_REVIEWER" || p.role === "SHARIAH_REVIEWER") {
    const g = p.role === "LEGAL_REVIEWER" ? "LEGAL" : "SHARIAH";
    const m = await tx.query("SELECT 1 FROM recipient_group_members WHERE group_code = $1 AND email = $2", [g, staff.email]);
    if (!m.rowCount) throw invalid(`Add ${staff.email} to the approved ${g === "LEGAL" ? "Legal" : "Shariah Compliance"} recipient group first.`);
  }
  try {
    await tx.query(
      `INSERT INTO role_assignments (staff_id, role, region, regions, business_unit, granted_by, granted_at, team, teams) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [p.staffId, p.role, region, regions, businessUnit, ctx.actor!.staffId, ctx.now, team, team ? [team] : []],
    );
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw conflict("The staff member already holds this role.");
    throw e;
  }
  await tx.query("UPDATE staff SET region = $2, business_unit = $3, updated_at = $4 WHERE id = $1", [p.staffId, region, businessUnit, ctx.now]);
  await audit(tx, ctx, { action: "ROLE_GRANTED", actorRole: "SUPER_ADMIN", details: { staffId: p.staffId, role: p.role, region, regions, team } });
  // A role move must follow through to this person's in-flight requests that are awaiting a state-scoped review.
  await rerouteOpenTasksForInitiator(tx, ctx, p.staffId, p.role);
  if (p.role === "UNIT_HEAD_PAYMENTS_COLLECTIONS") await moveWakeelUnitHeadReviews(tx, ctx);
}

/**
 * WakeelBoost merger (Dec 2026): WakeelBoost requests waiting at the Unit Head step with someone who is not a
 * Unit Head – Payments and Collections (or with nobody) move to the Payments and Collections Unit Head with the
 * fewest open requests. Runs whenever that role is granted, so requests waiting at go-live move with the first grant.
 */
export async function moveWakeelUnitHeadReviews(tx: Tx, ctx: Ctx): Promise<number> {
  const waiting = (
    await tx.query<{ id: string; application_id: string }>(
      `SELECT t.id, t.application_id FROM tasks t JOIN applications a ON a.id = t.application_id
        WHERE t.status = 'OPEN' AND t.stage = 'UNIT_HEAD_REVIEW' AND a.workflow = 'WAKEELBOOST'
          AND (t.assignee_id IS NULL OR t.assignee_role <> 'UNIT_HEAD_PAYMENTS_COLLECTIONS') ORDER BY t.entered_at`,
    )
  ).rows;
  let n = 0;
  for (const w of waiting) {
    const app = (await tx.query<AppRow>("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [w.application_id])).rows[0];
    const task = (await tx.query("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [w.id])).rows[0];
    if (!app || !task || task.status !== "OPEN") continue;
    const chosen = await chooseAssignee(tx, app, "UNIT_HEAD_REVIEW");
    if (!chosen.staffId) continue;
    await tx.query("UPDATE tasks SET assignee_id = $2, assignee_role = $3, assigned_at = $4 WHERE id = $1", [task.id, chosen.staffId, chosen.role, ctx.now]);
    await tx.query(
      `INSERT INTO assignment_changes (task_id, from_staff_id, to_staff_id, method, eligible_pool, changed_by, changed_at) VALUES ($1,$2,$3,'ROLE_SPLIT',$4,$5,$6)`,
      [task.id, task.assignee_id, chosen.staffId, JSON.stringify(chosen.pool.map((x) => ({ id: x.staff_id, role: x.role }))), ctx.actor?.staffId ?? null, ctx.now],
    );
    await audit(tx, ctx, {
      action: "TASK_REASSIGNED",
      actorRole: "SUPER_ADMIN",
      applicationId: app.id,
      stage: "UNIT_HEAD_REVIEW",
      reason: "WakeelBoost requests now go to the Unit Head – Payments and Collections.",
      assignmentFrom: task.assignee_id,
      assignmentTo: chosen.staffId,
      details: { taskId: task.id, method: "ROLE_SPLIT" },
    });
    await notifyAssignment(tx, ctx, app, task.id, "UNIT_HEAD_REVIEW", chosen.staffId, `:role-split:${ctx.now.getTime()}`);
    n++;
  }
  return n;
}

// ------------------------------------------------------------------ Team Lead coverage

const TEAM_RE = /^[A-Z0-9][A-Z0-9 _-]{1,40}$/;

/**
 * Super Admin maps a person as Team Lead for one or more states and, optionally, named teams. With no team named,
 * they cover every Relationship Manager in those states. Grants the role when the person does not hold it yet.
 * Requests already waiting with no Team Lead are then assigned automatically.
 */
export async function saveTeamLeadCoverage(ctx: Ctx, p: { staffId: string; states: string[]; teams: string[] }): Promise<{ assigned: number; granted: boolean }> {
  return adminOp(ctx, "TEAM_LEAD_COVERAGE_CHANGED", async (tx) => {
    if (!uuidRe.test(p.staffId)) throw notFound();
    if (p.staffId === ctx.actor!.staffId) throw forbidden("Super Admins cannot change their own role assignments.");
    const states = [...new Set(p.states.map((x) => x.trim()).filter(Boolean))];
    if (!states.length) throw invalid("Pick at least one state for this Team Lead.", { states: "Pick at least one state." });
    for (const st of states) if (!isRegion(st)) throw invalid(`Unknown state: ${st}.`, { states: "Unknown state." });
    const teams = [...new Set(p.teams.map((x) => x.trim().toUpperCase()).filter(Boolean))];
    for (const t of teams) if (!TEAM_RE.test(t)) throw invalid(`Team "${t}" can only use letters, digits, spaces, - or _.`, { teams: "Invalid team." });
    const current = (
      await tx.query<{ id: string; region: string | null; regions: string[] | null; team: string | null; teams: string[] }>(
        "SELECT id, region, regions, team, teams FROM role_assignments WHERE staff_id = $1 AND role = 'TEAM_LEAD' AND active FOR UPDATE",
        [p.staffId],
      )
    ).rows[0];
    let granted = false;
    if (!current) {
      await grantRoleInTx(tx, ctx, { staffId: p.staffId, role: "TEAM_LEAD", region: states[0], regions: states, team: teams[0] ?? null });
      await tx.query("UPDATE role_assignments SET teams = $2 WHERE staff_id = $1 AND role = 'TEAM_LEAD' AND active", [p.staffId, teams]);
      granted = true;
    } else {
      await tx.query("UPDATE role_assignments SET region = $2, regions = $3, team = $4, teams = $5 WHERE id = $1", [current.id, states[0], states, teams[0] ?? null, teams]);
    }
    await audit(tx, ctx, {
      action: "TEAM_LEAD_COVERAGE_CHANGED",
      actorRole: "SUPER_ADMIN",
      details: { staffId: p.staffId, before: current ? { states: current.regions?.length ? current.regions : [current.region].filter(Boolean), teams: current.teams } : null, after: { states, teams } },
    });
    const assigned = await assignWaitingTeamLeadReviews(tx, ctx);
    return { assigned, granted };
  });
}

/**
 * One-step fix for a Relationship Manager with no Team Lead: extend an existing Team Lead's coverage to the RM's
 * state (and the RM's team, when that Team Lead is named for specific teams).
 */
export async function coverRmWithTeamLead(ctx: Ctx, leadId: string, rmId: string) {
  if (!uuidRe.test(leadId) || !uuidRe.test(rmId)) throw notFound();
  const lead = (await db.query<{ region: string | null; regions: string[] | null; teams: string[] }>("SELECT region, regions, teams FROM role_assignments WHERE staff_id = $1 AND role = 'TEAM_LEAD' AND active", [leadId])).rows[0];
  if (!lead) throw notFound("This person is no longer a Team Lead.");
  const rm = (await db.query<{ state: string | null; team: string | null }>("SELECT coalesce(ra.region, s.region) AS state, ra.team FROM role_assignments ra JOIN staff s ON s.id = ra.staff_id WHERE ra.staff_id = $1 AND ra.role = 'RM' AND ra.active", [rmId])).rows[0];
  if (!rm) throw notFound("This person is no longer a Relationship Manager.");
  if (!rm.state) throw invalid("This Relationship Manager has no state yet. Set their state on the Staff page first.");
  if (leadId === rmId) throw invalid("A Relationship Manager cannot be their own Team Lead.");
  const states = lead.regions?.length ? lead.regions : lead.region ? [lead.region] : [];
  const teams = lead.teams ?? [];
  return saveTeamLeadCoverage(ctx, {
    staffId: leadId,
    states: [...states, rm.state],
    teams: teams.length && rm.team ? [...teams, rm.team] : teams,
  });
}

/** Stop someone being a Team Lead. Their open reviews go to another Team Lead in scope, or to the exception queue. */
export async function removeTeamLead(ctx: Ctx, staffId: string) {
  await revokeRole(ctx, { staffId, role: "TEAM_LEAD" });
  return withTx(async (tx) => assignWaitingTeamLeadReviews(tx, ctx));
}

/** Open Team Lead reviews with nobody assigned: give each to a Team Lead now in scope (same rules as routing). */
async function assignWaitingTeamLeadReviews(tx: Tx, ctx: Ctx): Promise<number> {
  const waiting = (
    await tx.query<{ id: string; application_id: string }>(
      "SELECT id, application_id FROM tasks WHERE status = 'OPEN' AND stage = 'TEAM_LEAD_REVIEW' AND assignee_id IS NULL ORDER BY entered_at",
    )
  ).rows;
  let n = 0;
  for (const w of waiting) {
    const app = (await tx.query<AppRow>("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [w.application_id])).rows[0];
    const task = (await tx.query("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [w.id])).rows[0];
    if (!app || !task || task.status !== "OPEN" || task.assignee_id) continue;
    const chosen = await chooseAssignee(tx, app, "TEAM_LEAD_REVIEW");
    if (!chosen.staffId) continue;
    await tx.query("UPDATE tasks SET assignee_id = $2, assignee_role = $3, assigned_at = $4 WHERE id = $1", [task.id, chosen.staffId, chosen.role, ctx.now]);
    await tx.query(
      `INSERT INTO assignment_changes (task_id, from_staff_id, to_staff_id, method, eligible_pool, changed_by, changed_at) VALUES ($1,NULL,$2,'TEAM_LEAD_COVERAGE',$3,$4,$5)`,
      [task.id, chosen.staffId, JSON.stringify(chosen.pool.map((x) => ({ id: x.staff_id, role: x.role }))), ctx.actor?.staffId ?? null, ctx.now],
    );
    await tx.query("UPDATE applications SET team_lead_id = $2, lock_version = lock_version + 1, updated_at = $3 WHERE id = $1", [app.id, chosen.staffId, ctx.now]);
    await audit(tx, ctx, { action: "TASK_REASSIGNED", actorRole: "SUPER_ADMIN", applicationId: app.id, stage: "TEAM_LEAD_REVIEW", reason: "Team Lead coverage now includes this request.", assignmentTo: chosen.staffId, details: { taskId: task.id, method: "TEAM_LEAD_COVERAGE" } });
    await notifyAssignment(tx, ctx, app, task.id, "TEAM_LEAD_REVIEW", chosen.staffId, `:coverage:${ctx.now.getTime()}`);
    n++;
  }
  return n;
}

export async function grantRole(ctx: Ctx, p: { staffId: string; role: string; region?: string | null; regions?: string[] | null; businessUnit?: string | null; team?: string | null }) {
  return adminOp(ctx, "ROLE_GRANTED", (tx) => grantRoleInTx(tx, ctx, p));
}

export async function revokeRole(ctx: Ctx, p: { staffId: string; role: string }) {
  return adminOp(ctx, "ROLE_REVOKED", async (tx) => {
    if (p.staffId === ctx.actor!.staffId) throw forbidden("Super Admins cannot change their own role assignments.");
    const r = await tx.query(
      "UPDATE role_assignments SET active = false, revoked_by = $3, revoked_at = $4 WHERE staff_id = $1 AND role = $2 AND active RETURNING id",
      [p.staffId, p.role, ctx.actor!.staffId, ctx.now],
    );
    if (!r.rowCount) throw notFound("Active assignment not found.");
    const moved = await unassignOpenTasks(tx, ctx, p.staffId, p.role);
    await audit(tx, ctx, { action: "ROLE_REVOKED", actorRole: "SUPER_ADMIN", details: { staffId: p.staffId, role: p.role, tasksUnassigned: moved } });
  });
}

/** Open tasks held under a revoked role (or by a suspended person) become unassigned exceptions. */
async function unassignOpenTasks(tx: Tx, ctx: Ctx, staffId: string, role: string | null): Promise<number> {
  const tasks = (
    await tx.query(
      `SELECT * FROM tasks WHERE assignee_id = $1 AND status = 'OPEN' ${role ? "AND assignee_role = $2" : ""} FOR UPDATE`,
      role ? [staffId, role] : [staffId],
    )
  ).rows;
  for (const t of tasks) {
    await tx.query("UPDATE tasks SET assignee_id = NULL, assigned_at = NULL WHERE id = $1", [t.id]);
    await tx.query(
      `INSERT INTO assignment_changes (task_id, from_staff_id, to_staff_id, method, changed_by, changed_at) VALUES ($1,$2,NULL,'UNASSIGNED_ON_REVOKE',$3,$4)`,
      [t.id, staffId, ctx.actor?.staffId ?? null, ctx.now],
    );
    await audit(tx, ctx, { action: "TASK_UNASSIGNED", applicationId: t.application_id, stage: t.stage, assignmentFrom: staffId, details: { taskId: t.id, reason: role ? "ROLE_REVOKED" : "STAFF_SUSPENDED" } });
  }
  return tasks.length;
}

/** Stages whose reviewer follows the initiator's state/team: retail Team Lead review, legacy ANM endorsement. */
const INITIATOR_SCOPED_STAGES = ["TEAM_LEAD_REVIEW", "BUSINESS_ENDORSEMENT"] as const;

function isInitiatorScoped(app: Pick<AppRow, "workflow" | "initiator_role">, stage: string): boolean {
  if (app.workflow === "RETAIL") return stage === "TEAM_LEAD_REVIEW";
  return stage === "BUSINESS_ENDORSEMENT" && app.initiator_role === "ANM";
}

/**
 * When a person's role assignment moves state/team, keep their open, state-scoped reviews with the reviewer for
 * the new scope instead of leaving them with the reviewer from the state they have left. The request's stored
 * scope is brought in step at the same time so later stages do not read stale values.
 */
async function rerouteOpenTasksForInitiator(tx: Tx, ctx: Ctx, staffId: string, role: string): Promise<void> {
  const rows = (
    await tx.query<{ app_id: string }>(
      `SELECT DISTINCT a.id AS app_id
         FROM applications a JOIN tasks t ON t.application_id = a.id AND t.status = 'OPEN'
        WHERE a.initiator_id = $1 AND a.initiator_role = $2
          AND a.status NOT IN ('COMPLETED','CLOSED','REJECTED','WITHDRAWN','EXPIRED')
          AND t.stage = ANY($3::text[])`,
      [staffId, role, INITIATOR_SCOPED_STAGES],
    )
  ).rows;
  for (const { app_id } of rows) {
    const app = (await tx.query<AppRow>("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [app_id])).rows[0];
    const task = (
      await tx.query<{ id: string; stage: Stage; assignee_id: string | null; assignee_role: Role }>(
        "SELECT id, stage, assignee_id, assignee_role FROM tasks WHERE application_id = $1 AND status = 'OPEN' FOR UPDATE",
        [app.id],
      )
    ).rows[0];
    if (!task || !isInitiatorScoped(app, task.stage)) continue;
    const before = { region: app.region, team: app.team, businessUnit: app.business_unit };
    await refreshInitiatorScope(tx, app);
    const scopeChanged = before.region !== app.region || before.team !== app.team || before.businessUnit !== app.business_unit;
    const chosen = await chooseAssignee(tx, app, task.stage, { preferred: task.assignee_id });
    if (chosen.staffId === task.assignee_id) {
      if (scopeChanged) {
        await tx.query("UPDATE applications SET region = $2, team = $3, business_unit = $4, lock_version = lock_version + 1, updated_at = $5 WHERE id = $1", [
          app.id, app.region, app.team, app.business_unit, ctx.now,
        ]);
        await audit(tx, ctx, {
          action: "ROUTING_SCOPE_REFRESHED",
          applicationId: app.id,
          stage: task.stage,
          reason: "Initiator's role assignment moved state/team.",
          details: { before, after: { region: app.region, team: app.team, businessUnit: app.business_unit } },
        });
      }
      continue;
    }
    await tx.query("UPDATE tasks SET assignee_id = $2, assignee_role = $3, assigned_at = $4 WHERE id = $1", [
      task.id, chosen.staffId, chosen.role, chosen.staffId ? ctx.now : null,
    ]);
    await tx.query(
      `INSERT INTO assignment_changes (task_id, from_staff_id, to_staff_id, method, eligible_pool, changed_by, changed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [task.id, task.assignee_id, chosen.staffId, chosen.staffId ? "REROUTED" : "UNASSIGNED_ON_SCOPE_CHANGE", JSON.stringify(chosen.pool.map((p) => ({ id: p.staff_id, role: p.role }))), ctx.actor?.staffId ?? null, ctx.now],
    );
    const col = STAGE_REVIEWER_COLUMN[task.stage];
    if (col === "team_lead_id") app.team_lead_id = chosen.staffId;
    else if (col === "endorser_id") app.endorser_id = chosen.staffId;
    await tx.query(
      "UPDATE applications SET region = $2, team = $3, business_unit = $4, team_lead_id = $5, endorser_id = $6, lock_version = lock_version + 1, updated_at = $7 WHERE id = $1",
      [app.id, app.region, app.team, app.business_unit, app.team_lead_id, app.endorser_id, ctx.now],
    );
    await audit(tx, ctx, {
      action: "TASK_REASSIGNED",
      applicationId: app.id,
      stage: task.stage,
      reason: "Initiator's state/team moved; review rerouted to the reviewer for the current scope.",
      assignmentFrom: task.assignee_id,
      assignmentTo: chosen.staffId,
      details: { taskId: task.id, method: "INITIATOR_SCOPE_CHANGE", scope: { region: app.region, team: app.team } },
    });
    if (chosen.staffId) {
      await notifyAssignment(tx, ctx, app, task.id, task.stage, chosen.staffId, `:scope:${ctx.now.getTime()}`);
      if (task.assignee_id) {
        await notify(tx, ctx.now, {
          recipientId: task.assignee_id,
          kind: "TASK_REASSIGNED_AWAY",
          title: `${app.ref} reassigned`,
          body: `${app.ref} was moved to the reviewer for ${app.region ?? "the new scope"}${app.team ? ` / ${app.team}` : ""} after the initiator's role assignment changed.`,
          applicationId: app.id,
          link: `/requests/${app.id}`,
          dedupeKey: `scope-reassigned-away:${task.id}:${ctx.now.getTime()}`,
        });
      }
    } else {
      await notifyAdminsUnassigned(tx, ctx, app, task.id, task.stage, chosen.role);
    }
  }
}

/** Eligible assignees for an open task, using the same rules as automatic routing. */
const uuidRe = /^[0-9a-f-]{36}$/i;

async function eligibleForTaskMatching(taskId: string, specFor: (tx: Tx, app: AppRow, stage: Stage) => Promise<AssignmentSpec>) {
  if (!uuidRe.test(taskId)) throw notFound();
  return withTx(async (tx) => {
    const t = (await tx.query("SELECT * FROM tasks WHERE id = $1", [taskId])).rows[0];
    if (!t) throw notFound();
    const app = (await tx.query<AppRow>("SELECT * FROM applications WHERE id = $1", [t.application_id])).rows[0];
    const spec = await specFor(tx, app, t.stage as Stage);
    if (spec.only && spec.only.filter(Boolean).length === 0) return [];
    const pool = await eligibleStaff(tx, spec.roles, spec.exclude, { team: spec.team, only: spec.only, region: spec.region });
    // No Team Lead for the exact team: offer the state's Team Leads so a team-name mismatch does not block a reroute.
    if (pool.length === 0 && t.stage === "TEAM_LEAD_REVIEW" && spec.team && spec.region) {
      return eligibleStaff(tx, spec.roles, spec.exclude, { team: null, only: spec.only, region: spec.region });
    }
    return pool;
  });
}

export async function eligibleForTask(taskId: string) {
  return eligibleForTaskMatching(taskId, (tx, app, stage) => assignmentSpec(tx, app, stage));
}

/** Credit review stages a Super Admin may reroute to any credit officer or CX reviewer, regardless of the band. */
const CREDIT_REVIEW_STAGES: readonly Stage[] = ["CX_CREDIT_REVIEW", "FIRST_CREDIT_REVIEW", "CREDIT_CORRECTION", "SECOND_CREDIT_REVIEW"];
const REROUTE_CREDIT_ROLES: readonly Role[] = ["CREDIT_OFFICER_1", "CREDIT_OFFICER_2", "CREDIT_OFFICER_3", "CX_CREDIT_REVIEWER"];

/**
 * Reroute-only spec: automatic routing still follows the amount-band rules, but a Super Admin rerouting a
 * credit review may choose any Credit Officer 1/2/3 or CX Credit Reviewer. The stage's separation-of-duties
 * exclusions (initiator, earlier approvers, prior reviewer) are kept unchanged.
 */
async function rerouteAssignmentSpec(tx: Tx, app: AppRow, stage: Stage): Promise<AssignmentSpec> {
  const spec = await assignmentSpec(tx, app, stage);
  if (CREDIT_REVIEW_STAGES.includes(stage)) return { ...spec, roles: [...REROUTE_CREDIT_ROLES] };
  // A pinned Unit Head stays strict for automatic routing, but a Super Admin must be able to pick any other
  // eligible Unit Head when the configured one is inactive, has lost the role or is excluded.
  if (stage === "UNIT_HEAD_REVIEW" && spec.only) return { ...spec, only: null, scopeNote: "Any eligible Unit Head (automatic routing keeps the configured officer)" };
  return spec;
}

export interface RerouteOption extends EligibleStaff {
  /** Kept for the form; every option now satisfies the stage's state/team scope. */
  in_scope: boolean;
}

/**
 * Choices for the Super Admin's reroute dropdown. A Team Lead review may only go to a Team Lead in the
 * request's state, and every other stage keeps its own separation-of-duties rules. Credit reviews may go to
 * any Credit Officer 1/2/3 or CX Credit Reviewer even when automatic routing would use the amount-band roles.
 */
export async function rerouteOptionsForTask(taskId: string): Promise<RerouteOption[]> {
  return (await eligibleForTaskMatching(taskId, rerouteAssignmentSpec)).map((p) => ({ ...p, in_scope: true }));
}

/** Super Admin resolves a missing assignee (or hands over an assignment) to an eligible officer. */
export async function adminAssignTask(ctx: Ctx, taskId: string, staffId: string, note: string) {
  return adminOp(ctx, "TASK_REASSIGNED", async (tx) => {
    if (!note || note.trim().length < 3) throw invalid("Enter a reason for the assignment.", { note: "Required." });
    if (staffId === ctx.actor!.staffId) throw forbidden("You cannot assign a task to yourself.");
    if (!uuidRe.test(taskId) || !uuidRe.test(staffId)) throw notFound();
    const t = (await tx.query("SELECT * FROM tasks WHERE id = $1", [taskId])).rows[0];
    if (!t) throw notFound();
    const app = (await tx.query<AppRow>("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [t.application_id])).rows[0];
    const task = (await tx.query("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [taskId])).rows[0];
    if (task.status !== "OPEN") throw conflict("This task is no longer open.");
    if (task.assignee_id === staffId) throw conflict("This task is already assigned to that officer. Choose another eligible officer to reroute it.");
    const spec = await rerouteAssignmentSpec(tx, app, task.stage as Stage);
    const pool = await eligibleStaff(tx, spec.roles, spec.exclude, { team: spec.team, only: spec.only, region: spec.region });
    const pick = pool.find((p) => p.staff_id === staffId);
    if (!pick) throw invalid("The selected officer is not eligible for this stage (role, state/team scope or separation of duties).");
    await tx.query("UPDATE tasks SET assignee_id = $2, assignee_role = $3, assigned_at = $4 WHERE id = $1", [taskId, staffId, pick.role, ctx.now]);
    await tx.query(
      `INSERT INTO assignment_changes (task_id, from_staff_id, to_staff_id, method, eligible_pool, changed_by, changed_at) VALUES ($1,$2,$3,'ADMIN',$4,$5,$6)`,
      [taskId, task.assignee_id, staffId, JSON.stringify(pool.map((p) => ({ id: p.staff_id, role: p.role }))), ctx.actor!.staffId, ctx.now],
    );
    const col = STAGE_REVIEWER_COLUMN[task.stage as Stage];
    if (col) await tx.query(`UPDATE applications SET ${col} = $2, lock_version = lock_version + 1, updated_at = $3 WHERE id = $1`, [app.id, staffId, ctx.now]);
    await audit(tx, ctx, { action: "TASK_REASSIGNED", actorRole: "SUPER_ADMIN", applicationId: app.id, stage: task.stage, reason: note, assignmentFrom: task.assignee_id, assignmentTo: staffId, details: { taskId, scope: { team: spec.team ?? null, region: spec.region ?? null } } });
    await notifyAssignment(tx, ctx, app, taskId, task.stage as Stage, staffId, `:admin:${ctx.now.getTime()}`);
    await notifyExceptionReviewer(tx, ctx, app, taskId, task.stage as Stage, staffId);
    // The officer who previously held the task is told it has moved (in-app; no customer details).
    if (task.assignee_id && task.assignee_id !== staffId) {
      const to = (await tx.query<{ full_name: string }>("SELECT full_name FROM staff WHERE id = $1", [staffId])).rows[0]?.full_name ?? "another officer";
      await notify(tx, ctx.now, {
        recipientId: task.assignee_id,
        kind: "TASK_REASSIGNED_AWAY",
        title: `${app.ref} reassigned`,
        body: `The Super Admin reassigned ${app.ref} to ${to}. Reason: ${note.trim()}`,
        applicationId: app.id,
        link: `/requests/${app.id}`,
        dedupeKey: `reassigned-away:${taskId}:${ctx.now.getTime()}`,
      });
    }
  });
}

// ------------------------------------------------------------------ recipient groups & directory

export async function addGroupMember(ctx: Ctx, group: string, rawEmail: string) {
  return adminOp(ctx, "GROUP_MEMBER_ADDED", async (tx) => {
    if (group !== "LEGAL" && group !== "SHARIAH") throw invalid("Unknown group.");
    const email = rawEmail.trim().toLowerCase();
    if (!isStaffDomain(email)) throw invalid(`Recipients must be internal @${config.staffEmailDomain} addresses.`);
    const dir = await directoryEntry(tx, email);
    if (!dir || !dir.active) throw invalid("This address is not in the bank directory allowlist.");
    await tx.query("INSERT INTO recipient_group_members (group_code, email, added_by, added_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [group, email, ctx.actor!.staffId, ctx.now]);
    await audit(tx, ctx, { action: "GROUP_MEMBER_ADDED", actorRole: "SUPER_ADMIN", details: { group, email } });
  });
}
export async function removeGroupMember(ctx: Ctx, group: string, email: string) {
  return adminOp(ctx, "GROUP_MEMBER_REMOVED", async (tx) => {
    await tx.query("DELETE FROM recipient_group_members WHERE group_code = $1 AND email = $2", [group, email.toLowerCase()]);
    await audit(tx, ctx, { action: "GROUP_MEMBER_REMOVED", actorRole: "SUPER_ADMIN", details: { group, email } });
  });
}

// ------------------------------------------------------------------ offer templates

export async function createTemplateVersion(ctx: Ctx, p: { name: string; bodyHtml: string; productionApproved: boolean; notes?: string }) {
  return adminOp(ctx, "TEMPLATE_CREATED", async (tx) => {
    const errors = validateTemplate(p.bodyHtml);
    if (errors.length) throw invalid(errors.join(" "));
    const v = (await tx.query<{ max: number | null }>("SELECT max(version) AS max FROM offer_templates WHERE name = $1", [p.name])).rows[0].max ?? 0;
    const r = await tx.query<{ id: string }>(
      `INSERT INTO offer_templates (name, version, body_html, status, production_approved, notes, created_by, created_at) VALUES ($1,$2,$3,'DRAFT',$4,$5,$6,$7) RETURNING id`,
      [p.name.trim(), v + 1, p.bodyHtml, p.productionApproved, p.notes ?? null, ctx.actor!.staffId, ctx.now],
    );
    await audit(tx, ctx, { action: "TEMPLATE_CREATED", actorRole: "SUPER_ADMIN", details: { templateId: r.rows[0].id, name: p.name, version: v + 1, productionApproved: p.productionApproved } });
    return r.rows[0].id;
  });
}
export async function activateTemplate(ctx: Ctx, templateId: string) {
  return adminOp(ctx, "TEMPLATE_ACTIVATED", async (tx) => {
    const t = (await tx.query("SELECT * FROM offer_templates WHERE id = $1", [templateId])).rows[0];
    if (!t) throw notFound();
    // One active template per applicant type: retire only the one it replaces.
    await tx.query(
      `UPDATE offer_templates SET status = 'RETIRED' WHERE status = 'ACTIVE' AND coalesce(applicant_type,'ALL') = coalesce($1,'ALL')
          AND coalesce(product_code,'WAKEELBOOST') = coalesce($2,'WAKEELBOOST') AND coalesce(structure,'ALL') = coalesce($3,'ALL')`,
      [t.applicant_type, t.product_code, t.structure],
    );
    await tx.query("UPDATE offer_templates SET status = 'ACTIVE', activated_by = $2, activated_at = $3 WHERE id = $1", [templateId, ctx.actor!.staffId, ctx.now]);
    await audit(tx, ctx, { action: "TEMPLATE_ACTIVATED", actorRole: "SUPER_ADMIN", details: { templateId, name: t.name, version: t.version } });
  });
}

// ------------------------------------------------------------------ schedules

export async function updateMonthlySchedule(ctx: Ctx, p: { enabled: boolean; dayOfMonth: number; hour: number; minute: number; recipientIds: string[] }) {
  return adminOp(ctx, "SCHEDULE_UPDATED", async (tx) => {
    if (p.dayOfMonth < 1 || p.dayOfMonth > 28 || p.hour < 0 || p.hour > 23 || p.minute < 0 || p.minute > 59) throw invalid("Invalid schedule.");
    for (const id of p.recipientIds) {
      const s = await tx.query("SELECT 1 FROM staff WHERE id = $1 AND status = 'ACTIVE'", [id]);
      if (!s.rowCount) throw invalid("Recipients must be active provisioned staff.");
    }
    await tx.query(
      `UPDATE schedule_settings SET enabled=$1, day_of_month=$2, hour=$3, minute=$4, recipient_staff_ids=$5, updated_by=$6, updated_at=$7 WHERE code='MONTHLY_REPORT'`,
      [p.enabled, p.dayOfMonth, p.hour, p.minute, p.recipientIds, ctx.actor!.staffId, ctx.now],
    );
    await audit(tx, ctx, { action: "SCHEDULE_UPDATED", actorRole: "SUPER_ADMIN", details: { code: "MONTHLY_REPORT", ...p } });
  });
}

/** Weekly Divisional Head report (Sundays): on/off, send time and extra recipients beyond the Divisional Heads. */
export async function updateDhWeeklySchedule(ctx: Ctx, p: { enabled: boolean; hour: number; minute: number; recipientIds: string[]; teamEnabled?: boolean }) {
  return adminOp(ctx, "SCHEDULE_UPDATED", async (tx) => {
    if (!Number.isInteger(p.hour) || !Number.isInteger(p.minute) || p.hour < 0 || p.hour > 23 || p.minute < 0 || p.minute > 59) throw invalid("Invalid schedule.");
    for (const id of p.recipientIds) {
      const s = await tx.query("SELECT 1 FROM staff WHERE id = $1 AND status = 'ACTIVE'", [id]);
      if (!s.rowCount) throw invalid("Recipients must be active provisioned staff.");
    }
    await tx.query(
      `UPDATE schedule_settings SET enabled=$1, hour=$2, minute=$3, recipient_staff_ids=$4, updated_by=$5, updated_at=$6 WHERE code='DH_WEEKLY_REPORT'`,
      [p.enabled, p.hour, p.minute, p.recipientIds, ctx.actor!.staffId, ctx.now],
    );
    if (p.teamEnabled !== undefined)
      await tx.query(`UPDATE schedule_settings SET enabled=$1, hour=$2, minute=$3, updated_by=$4, updated_at=$5 WHERE code='TEAM_WEEKLY_REPORT'`, [p.teamEnabled, p.hour, p.minute, ctx.actor!.staffId, ctx.now]);
    await audit(tx, ctx, { action: "SCHEDULE_UPDATED", actorRole: "SUPER_ADMIN", details: { code: "DH_WEEKLY_REPORT", ...p } });
  });
}

export async function isSuperAdmin(staffId: string) {
  return holdsRole(db, staffId, "SUPER_ADMIN");
}
export type { Role };

/** Upload a new DOCX offer template version for an applicant type (saved as DRAFT until activated). */
export async function createDocxTemplateVersion(ctx: Ctx, p: { name: string; applicantType: string; filename: string; data: Buffer; productionApproved: boolean; notes?: string }) {
  if (!["INDIVIDUAL", "ENTERPRISE", "LIMITED"].includes(p.applicantType)) throw invalid("Choose the applicant type this template is for.");
  assertDocx(p.data);
  const errors = await validateDocxTemplate(p.data, p.applicantType as ApplicantType);
  if (errors.length) throw invalid(`The template cannot be used: ${errors.join(" ")}`);
  const key = `templates/offer/${randomUUID()}.docx`;
  await objectStore().put(key, p.data, DOCX_MIME);
  return adminOp(ctx, "TEMPLATE_CREATED", async (tx) => {
    const v = (await tx.query<{ max: number | null }>("SELECT max(version) AS max FROM offer_templates WHERE name = $1 AND applicant_type = $2", [p.name.trim(), p.applicantType])).rows[0].max ?? 0;
    const r = await tx.query<{ id: string }>(
      `INSERT INTO offer_templates (name, version, format, applicant_type, storage_key, source_filename, status, production_approved, approved_by, approved_at, notes, created_by, created_at)
       VALUES ($1,$2,'DOCX',$3,$4,$5,'DRAFT',$6,$7,$8,$9,$10,$11) RETURNING id`,
      [p.name.trim(), v + 1, p.applicantType, key, p.filename.slice(0, 200), p.productionApproved, p.productionApproved ? ctx.actor!.staffId : null, p.productionApproved ? ctx.now : null, p.notes ?? null, ctx.actor!.staffId, ctx.now],
    );
    await audit(tx, ctx, { action: "TEMPLATE_CREATED", actorRole: "SUPER_ADMIN", details: { templateId: r.rows[0].id, name: p.name, applicantType: p.applicantType, version: v + 1, format: "DOCX", productionApproved: p.productionApproved } });
    return r.rows[0].id;
  });
}

/** Record the bank's approval of a template version for production offers. */
export async function approveTemplate(ctx: Ctx, templateId: string) {
  return adminOp(ctx, "TEMPLATE_APPROVED", async (tx) => {
    const r = await tx.query("UPDATE offer_templates SET production_approved = true, approved_by = $2, approved_at = $3 WHERE id = $1 AND NOT production_approved RETURNING name, version, applicant_type", [templateId, ctx.actor!.staffId, ctx.now]);
    if (!r.rowCount) throw conflict("Template not found or already approved.");
    await audit(tx, ctx, { action: "TEMPLATE_APPROVED", actorRole: "SUPER_ADMIN", details: { templateId, ...r.rows[0] } });
  });
}

// ------------------------------------------------------------------ bulk provisioning and bulk role assignment

export const STAFF_TEMPLATE_CSV = "Full name,Email,State,Business unit\nAdaeze Example,adaeze.example@altbank.ng,LAGOS,Retail\nMusa Example,musa.example@altbank.ng,,Finance\n";
export const MAX_BULK_STAFF_ROWS = 5000;

export interface BulkStaffRow {
  row: number;
  email: string;
  fullName: string;
  region: string | null;
  businessUnit: string | null;
  outcome: "NEW" | "EXISTS" | "ERROR";
  /** Not in the bank directory: added to it only when the admin chose to. */
  addsToDirectory?: boolean;
  message?: string;
}
export interface BulkStaffSummary {
  filename: string;
  totalRows: number;
  toCreate: number;
  existing: number;
  errors: number;
  addsToDirectory: number;
  rows: BulkStaffRow[];
  applied: boolean;
  created: number;
}

/** "Lagos", "lagos state", "Abuja", "FCT" … → the state as ARAF stores it ("LAGOS", "FCT (ABUJA)"). */
export function normaliseState(v: string): string | null {
  const s = v.toUpperCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").replace(/\s+STATE$/, "").trim();
  if (!s) return null;
  return normaliseNigerianState(s) ?? s; // unresolved labels are returned as written so validation reports them
}
const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");
const COLS: Record<string, string[]> = {
  email: ["email", "emailaddress", "workemail", "mail"],
  fullName: ["fullname", "name", "staffname", "employeename"],
  region: ["state", "region", "location"],
  businessUnit: ["businessunit", "unit", "department", "dept"],
};

/**
 * Bulk staff provisioning from a spreadsheet of names and emails. Rows are checked exactly like single
 * provisioning (verified @altbank.ng email, bank directory entry, known state); people who already have a
 * staff record are left alone. With `addToDirectory`, emails missing from the bank directory are added to it
 * (audited) instead of being refused. Nothing is saved on a dry run; on commit, valid new rows are created in
 * one transaction and rows with problems are skipped and reported. No roles are granted here.
 */
export async function bulkProvisionStaff(ctx: Ctx, p: { filename: string; data: Buffer; dryRun: boolean; addToDirectory: boolean }): Promise<BulkStaffSummary> {
  const grid = await readSpreadsheet(p.filename, p.data);
  const header = (grid[0] ?? []).map(headerKey);
  const col = (k: string) => header.findIndex((h) => COLS[k].includes(h));
  const ci = { email: col("email"), fullName: col("fullName"), region: col("region"), businessUnit: col("businessUnit") };
  if (ci.email < 0 || ci.fullName < 0) throw invalid("The file needs an Email column and a Full name column (download the template).");
  const body = grid.slice(1).filter((r) => r.some((c) => String(c ?? "").trim()));
  if (body.length === 0) throw invalid("The file has no staff rows.");
  if (body.length > MAX_BULK_STAFF_ROWS) throw invalid(`Upload at most ${MAX_BULK_STAFF_ROWS.toLocaleString()} rows at a time.`);

  return adminOp(ctx, "STAFF_BULK_PROVISIONED", async (tx) => {
    const cell = (r: string[], i: number) => (i >= 0 ? String(r[i] ?? "").replace(/\s+/g, " ").trim() : "");
    const parsed = body.map((r, i) => ({
      row: i + 2,
      email: cell(r, ci.email).toLowerCase(),
      fullName: cell(r, ci.fullName),
      region: normaliseState(cell(r, ci.region)),
      businessUnit: cell(r, ci.businessUnit).slice(0, 80) || null,
    }));
    const emails = parsed.map((x) => x.email).filter(Boolean);
    const staffSet = new Set((await tx.query<{ email: string }>("SELECT email FROM staff WHERE email = ANY($1)", [emails])).rows.map((r) => r.email));
    const dir = new Map((await tx.query<{ email: string; active: boolean; is_group_mailbox: boolean }>("SELECT email, active, is_group_mailbox FROM bank_directory WHERE email = ANY($1)", [emails])).rows.map((r) => [r.email, r]));
    const seen = new Set<string>();
    const rows: BulkStaffRow[] = parsed.map((x) => {
      const problems: string[] = [];
      let addsToDirectory = false;
      if (!/^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(x.email)) problems.push(x.email ? "email is not valid" : "email is missing");
      else if (!isStaffDomain(x.email)) problems.push(`email must be an @${config.staffEmailDomain} address`);
      if (x.fullName.replace(/[^a-z]/gi, "").length < 2) problems.push("full name is missing");
      if (x.region && !isRegion(x.region)) problems.push(`"${x.region}" is not a Nigerian state`);
      if (x.email && seen.has(x.email)) problems.push("email appears more than once in the file");
      if (x.email) seen.add(x.email);
      if (!problems.length && staffSet.has(x.email)) return { ...x, outcome: "EXISTS" as const, message: "Already provisioned; left unchanged." };
      if (!problems.length) {
        const d = dir.get(x.email);
        if (d?.is_group_mailbox) problems.push("group mailboxes cannot be staff");
        else if (d && !d.active) problems.push("marked as no longer active in the bank directory");
        else if (!d) {
          if (p.addToDirectory) addsToDirectory = true;
          else problems.push("not in the bank directory (upload the directory, or tick “Also add them to the bank directory”)");
        }
      }
      return problems.length ? { ...x, outcome: "ERROR" as const, message: problems.join("; ") } : { ...x, outcome: "NEW" as const, addsToDirectory };
    });
    const fresh = rows.filter((r) => r.outcome === "NEW");
    const summary: BulkStaffSummary = {
      filename: p.filename.slice(0, 200),
      totalRows: rows.length,
      toCreate: fresh.length,
      existing: rows.filter((r) => r.outcome === "EXISTS").length,
      errors: rows.filter((r) => r.outcome === "ERROR").length,
      addsToDirectory: fresh.filter((r) => r.addsToDirectory).length,
      rows,
      applied: false,
      created: 0,
    };
    if (p.dryRun) return summary;
    for (const r of fresh) {
      if (r.addsToDirectory) {
        await tx.query("INSERT INTO bank_directory (email, full_name, source, updated_at) VALUES ($1,$2,'staff-bulk-upload',$3) ON CONFLICT (email) DO NOTHING", [r.email, r.fullName, ctx.now]);
      }
      const ins = await tx.query<{ id: string }>(
        "INSERT INTO staff (email, full_name, region, business_unit, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6) ON CONFLICT (email) DO NOTHING RETURNING id",
        [r.email, r.fullName, r.region, r.businessUnit, ctx.actor!.staffId, ctx.now],
      );
      if (!ins.rows[0]) continue; // provisioned by someone else a moment ago
      summary.created++;
      await audit(tx, ctx, { action: "STAFF_PROVISIONED", actorRole: "SUPER_ADMIN", details: { staffId: ins.rows[0].id, email: r.email, region: r.region, via: "bulk upload", addedToDirectory: !!r.addsToDirectory } });
    }
    summary.applied = true;
    await audit(tx, ctx, { action: "STAFF_BULK_PROVISIONED", actorRole: "SUPER_ADMIN", details: { filename: summary.filename, rows: summary.totalRows, created: summary.created, alreadyProvisioned: summary.existing, skippedWithErrors: summary.errors, addedToDirectory: summary.addsToDirectory } });
    return summary;
  });
}

export interface BulkGrantResult {
  granted: number;
  alreadyHeld: number;
  failed: { staffId: string; name: string; message: string }[];
}

/**
 * Assign one role to many staff at once. Each person goes through exactly the same checks and audit as a
 * single grant (state, team, single-holder positions, recipient groups, not your own roles); anyone who
 * cannot be given the role is reported and the rest are still granted.
 */
export async function bulkGrantRole(ctx: Ctx, p: { staffIds: string[]; role: string; region?: string | null; regions?: string[] | null; team?: string | null; businessUnit?: string | null }): Promise<BulkGrantResult> {
  const ids = [...new Set(p.staffIds.filter((x) => /^[0-9a-f-]{36}$/i.test(x)))];
  if (!ids.length) throw invalid("Select at least one staff member.");
  if (ids.length > 500) throw invalid("Assign roles to at most 500 people at a time.");
  if (!isRole(p.role)) throw invalid("Choose a role.", { role: "Required." });
  await adminOp(ctx, "ROLE_BULK_GRANTED", async () => undefined); // Super Admin only (denials audited)
  const names = new Map((await db.query<{ id: string; full_name: string }>("SELECT id, full_name FROM staff WHERE id = ANY($1)", [ids])).rows.map((r) => [r.id, r.full_name]));
  const out: BulkGrantResult = { granted: 0, alreadyHeld: 0, failed: [] };
  for (const staffId of ids) {
    try {
      await grantRole(ctx, { staffId, role: p.role, region: p.region || null, regions: p.regions ?? null, team: p.team || null, businessUnit: p.businessUnit || null });
      out.granted++;
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      if (e.code === "FORBIDDEN" && /Super Admin access is required/.test(e.message)) throw e;
      if (e.code === "CONFLICT" && /already holds this role/.test(e.message)) out.alreadyHeld++;
      else out.failed.push({ staffId, name: names.get(staffId) ?? staffId, message: e.message });
    }
  }
  await auditOutsideTx(ctx, { action: "ROLE_BULK_GRANTED", actorRole: "SUPER_ADMIN", details: { role: p.role, region: p.region || null, regions: p.regions ?? null, team: p.team || null, selected: ids.length, granted: out.granted, alreadyHeld: out.alreadyHeld, failed: out.failed.length } });
  return out;
}
