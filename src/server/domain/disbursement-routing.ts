/**
 * Super Admin configuration for the two-level disbursement: the central ("middle") disbursement team, the
 * Pre-disbursement Officer assignment rules, and the on/off switch. Every change needs a reason and is audited.
 * Zones are created and named by the Super Admin, who decides which states belong to each; an officer's zone is
 * the one they are placed in directly, else the zone of the state on their staff profile. Nobody is assumed.
 */
import type { Db } from "../db";
import { db, withTx } from "../db";
import type { Ctx } from "../context";
import { audit } from "../audit";
import { conflict, forbidden, invalid, notFound } from "../errors";
import { holdsRole } from "./access";
import { REGIONS } from "./roles";
import { loadZones, zoneOfOfficer, type Zone } from "./disbursement-zones";

export const PDO_RULE_KINDS = ["ORIGINATOR", "TEAM", "BUSINESS_UNIT", "PRODUCT", "CENTRAL"] as const;
export type PdoRuleKind = (typeof PDO_RULE_KINDS)[number];
export const PDO_RULE_LABELS: Record<PdoRuleKind, string> = {
  ORIGINATOR: "Originating officer",
  TEAM: "Team",
  BUSINESS_UNIT: "Business unit",
  PRODUCT: "Product",
  CENTRAL: "Central (everything else)",
};

async function asSuperAdmin(ctx: Ctx, reason: string) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  if (!(await holdsRole(db, actor.staffId, "SUPER_ADMIN"))) throw forbidden("Only a Super Admin can change disbursement routing.");
  if ((reason ?? "").trim().length < 5) throw invalid("Give a reason (at least 5 characters).", { reason: "Reason required." });
  return actor;
}

export interface OfficerRow {
  id: string;
  full_name: string;
  email: string;
  role: string;
  region: string | null;
  zone: Zone | null;
  /** Placed in the zone directly by the Super Admin (not from their state). */
  zone_direct: boolean;
  central: boolean;
  open: number;
}

export async function routingOverview(q: Db) {
  const zs = await loadZones(q);
  const officers = (
    await q.query<Omit<OfficerRow, "zone" | "zone_direct">>(
      `SELECT s.id, s.full_name, s.email, ra.role, s.region,
              EXISTS (SELECT 1 FROM disbursement_central_officers c WHERE c.staff_id = s.id) AS central,
              (SELECT count(*)::int FROM tasks t WHERE t.assignee_id = s.id AND t.status = 'OPEN') AS open
         FROM role_assignments ra JOIN staff s ON s.id = ra.staff_id
        WHERE ra.active AND s.status = 'ACTIVE' AND ra.role IN ('DISBURSEMENT_OFFICER_1','DISBURSEMENT_OFFICER_2','PRE_DISBURSEMENT_OFFICER')
        ORDER BY ra.role, s.full_name`,
    )
  ).rows.map((r) => ({ ...r, zone: zoneOfOfficer(zs, r.id, r.region), zone_direct: zs.byOfficer.has(r.id) }));
  const rules = (
    await q.query<{ id: string; kind: PdoRuleKind; value: string | null; staff_id: string; staff_name: string; reason: string; created_at: Date }>(
      `SELECT r.id, r.kind, r.value, r.staff_id, s.full_name AS staff_name, r.reason, r.created_at
         FROM pdo_routing_rules r JOIN staff s ON s.id = r.staff_id WHERE r.active ORDER BY array_position(ARRAY['ORIGINATOR','TEAM','BUSINESS_UNIT','PRODUCT','CENTRAL'], r.kind), r.value, s.full_name`,
    )
  ).rows;
  const settings = (await q.query<{ two_level_enabled: boolean; cutoff: string }>("SELECT two_level_enabled, to_char(cutoff_time, 'HH24:MI') AS cutoff FROM disbursement_settings WHERE id = 1")).rows[0];
  const waiting = Number(
    (await q.query<{ n: string }>("SELECT count(*) AS n FROM tasks WHERE status = 'OPEN' AND assignee_id IS NULL AND stage IN ('DISBURSEMENT_CHECK','INITIAL_DISBURSEMENT_APPROVAL','PDO_REVIEW','FINAL_BOOKING_INITIATION','FINAL_BOOKING_APPROVAL')")).rows[0].n,
  );
  const unzoned = REGIONS.filter((st) => !zs.byState.has(st));
  return { officers, rules, settings, waiting, zones: zs.zones, unzoned };
}

export async function setCentralOfficer(ctx: Ctx, p: { staffId: string; central: boolean; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  return withTx(async (tx) => {
    const ok = await tx.query("SELECT 1 FROM role_assignments WHERE staff_id = $1 AND active AND role IN ('DISBURSEMENT_OFFICER_1','DISBURSEMENT_OFFICER_2')", [p.staffId]);
    if (!ok.rowCount) throw invalid("Only an active Disbursement Officer can be on the central team.");
    if (p.central) await tx.query("INSERT INTO disbursement_central_officers (staff_id, reason, added_by, added_at) VALUES ($1,$2,$3,$4) ON CONFLICT (staff_id) DO NOTHING", [p.staffId, p.reason.trim(), actor.staffId, ctx.now]);
    else await tx.query("DELETE FROM disbursement_central_officers WHERE staff_id = $1", [p.staffId]);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: p.central ? "DISBURSEMENT_CENTRAL_ADDED" : "DISBURSEMENT_CENTRAL_REMOVED", reason: p.reason.trim(), details: { staffId: p.staffId } });
  });
}

export async function addPdoRule(ctx: Ctx, p: { kind: string; value: string; staffId: string; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  if (!(PDO_RULE_KINDS as readonly string[]).includes(p.kind)) throw invalid("Choose what the rule matches.", { kind: "Choose a rule type." });
  const value = p.kind === "CENTRAL" ? null : (p.value ?? "").trim();
  if (p.kind !== "CENTRAL" && !value) throw invalid("Enter what the rule matches (officer, team, business unit or product).", { value: "Required." });
  return withTx(async (tx) => {
    const ok = await tx.query("SELECT 1 FROM role_assignments WHERE staff_id = $1 AND active AND role = 'PRE_DISBURSEMENT_OFFICER'", [p.staffId]);
    if (!ok.rowCount) throw invalid("Choose an active Pre-disbursement Officer.", { staffId: "Not a PDO." });
    let v = value;
    if (p.kind === "ORIGINATOR") {
      const s = (await tx.query<{ id: string }>("SELECT id FROM staff WHERE id::text = $1 OR lower(email) = lower($1)", [value])).rows[0];
      if (!s) throw notFound("No staff member with that email.");
      v = s.id;
    }
    const dup = await tx.query("SELECT 1 FROM pdo_routing_rules WHERE active AND kind = $1 AND coalesce(value,'') = coalesce($2,'') AND staff_id = $3", [p.kind, v, p.staffId]);
    if (dup.rowCount) throw conflict("This rule already exists.");
    const r = await tx.query<{ id: string }>("INSERT INTO pdo_routing_rules (kind, value, staff_id, reason, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [p.kind, v, p.staffId, p.reason.trim(), actor.staffId, ctx.now]);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "PDO_RULE_ADDED", reason: p.reason.trim(), details: { ruleId: r.rows[0].id, kind: p.kind, value: v, staffId: p.staffId } });
  });
}

export async function endPdoRule(ctx: Ctx, p: { id: string; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  return withTx(async (tx) => {
    const r = await tx.query("UPDATE pdo_routing_rules SET active = false, ended_by = $2, ended_at = $3 WHERE id = $1 AND active RETURNING kind, value, staff_id", [p.id, actor.staffId, ctx.now]);
    if (!r.rowCount) throw notFound("Rule not found or already ended.");
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "PDO_RULE_ENDED", reason: p.reason.trim(), details: { ruleId: p.id, ...r.rows[0] } });
  });
}

export async function setTwoLevelEnabled(ctx: Ctx, p: { enabled: boolean; reason: string }) {
  await asSuperAdmin(ctx, p.reason);
  return withTx(async (tx) => {
    await tx.query("UPDATE disbursement_settings SET two_level_enabled = $1, updated_by = $2, updated_at = $3 WHERE id = 1", [p.enabled, ctx.actor!.staffId, ctx.now]);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "TWO_LEVEL_DISBURSEMENT_SWITCHED", reason: p.reason.trim(), details: { enabled: p.enabled, note: "Applies to requests whose signed pack is submitted from now on" } });
  });
}

// ---- Zones -------------------------------------------------------------------------------------------------

const cleanName = (n: string) => (n ?? "").replace(/\s+/g, " ").trim();
function checkName(n: string) {
  if (n.length < 2 || n.length > 60) throw invalid("Give the zone a name of 2 to 60 characters.", { name: "2 to 60 characters." });
}
async function liveZone(tx: Db, id: string) {
  const z = (await tx.query<{ id: string; name: string }>("SELECT id, name FROM disbursement_zones WHERE id = $1 AND active", [id])).rows[0];
  if (!z) throw notFound("Zone not found.");
  return z;
}
async function nameTaken(tx: Db, name: string, exceptId: string | null) {
  const r = await tx.query("SELECT 1 FROM disbursement_zones WHERE active AND lower(trim(name)) = lower($1) AND id::text <> coalesce($2, '')", [name, exceptId]);
  if (r.rowCount) throw conflict(`There is already a zone called ${name}.`);
}

export async function createZone(ctx: Ctx, p: { name: string; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  const name = cleanName(p.name);
  checkName(name);
  return withTx(async (tx) => {
    await nameTaken(tx, name, null);
    const r = await tx.query<{ id: string }>("INSERT INTO disbursement_zones (name, created_by, created_at) VALUES ($1,$2,$3) RETURNING id", [name, actor.staffId, ctx.now]);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "DISBURSEMENT_ZONE_CREATED", reason: p.reason.trim(), details: { zoneId: r.rows[0].id, name } });
    return r.rows[0].id;
  });
}

export async function renameZone(ctx: Ctx, p: { id: string; name: string; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  const name = cleanName(p.name);
  checkName(name);
  return withTx(async (tx) => {
    const z = await liveZone(tx, p.id);
    await nameTaken(tx, name, p.id);
    await tx.query("UPDATE disbursement_zones SET name = $2, updated_by = $3, updated_at = $4 WHERE id = $1", [p.id, name, actor.staffId, ctx.now]);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "DISBURSEMENT_ZONE_RENAMED", reason: p.reason.trim(), details: { zoneId: p.id, from: z.name, to: name } });
  });
}

/** Set exactly which states belong to a zone. A state picked here moves out of any other zone. */
export async function setZoneStates(ctx: Ctx, p: { id: string; states: string[]; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  const states = [...new Set(p.states.map((x) => x.trim().toUpperCase()))];
  const bad = states.filter((x) => !(REGIONS as readonly string[]).includes(x));
  if (bad.length) throw invalid(`Not a state: ${bad.join(", ")}.`, { states: "Unknown state." });
  return withTx(async (tx) => {
    const z = await liveZone(tx, p.id);
    const before = (await tx.query<{ state: string; zone: string }>("SELECT s.state, z.name AS zone FROM disbursement_zone_states s JOIN disbursement_zones z ON z.id = s.zone_id WHERE s.state = ANY($1::text[]) OR s.zone_id = $2", [states, p.id])).rows;
    await tx.query("DELETE FROM disbursement_zone_states WHERE zone_id = $1 OR state = ANY($2::text[])", [p.id, states]);
    if (states.length) await tx.query("INSERT INTO disbursement_zone_states (state, zone_id) SELECT unnest($1::text[]), $2", [states, p.id]);
    await tx.query("UPDATE disbursement_zones SET updated_by = $2, updated_at = $3 WHERE id = $1", [p.id, actor.staffId, ctx.now]);
    const movedIn = before.filter((b) => b.zone !== z.name).map((b) => `${b.state} (from ${b.zone})`);
    const removed = before.filter((b) => b.zone === z.name && !states.includes(b.state)).map((b) => b.state);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "DISBURSEMENT_ZONE_STATES_SET", reason: p.reason.trim(), details: { zoneId: p.id, zone: z.name, states, movedIn, removed } });
  });
}

/** Retire a zone. Its states must be moved to another zone first; officers placed in it go back to their state. */
export async function retireZone(ctx: Ctx, p: { id: string; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  return withTx(async (tx) => {
    const z = await liveZone(tx, p.id);
    const n = Number((await tx.query<{ n: string }>("SELECT count(*) AS n FROM disbursement_zone_states WHERE zone_id = $1", [p.id])).rows[0].n);
    if (n) throw conflict(`Move the ${n} state${n === 1 ? "" : "s"} in ${z.name} to another zone first.`);
    const placed = (await tx.query<{ staff_id: string }>("DELETE FROM disbursement_officer_zones WHERE zone_id = $1 RETURNING staff_id", [p.id])).rows.map((r) => r.staff_id);
    await tx.query("UPDATE disbursement_zones SET active = false, updated_by = $2, updated_at = $3 WHERE id = $1", [p.id, actor.staffId, ctx.now]);
    await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "DISBURSEMENT_ZONE_RETIRED", reason: p.reason.trim(), details: { zoneId: p.id, name: z.name, officersReleased: placed } });
  });
}

/** Place a Disbursement Officer in a zone directly, or (zoneId empty) go back to the zone of their state. */
export async function setOfficerZone(ctx: Ctx, p: { staffId: string; zoneId: string; reason: string }) {
  const actor = await asSuperAdmin(ctx, p.reason);
  return withTx(async (tx) => {
    const ok = await tx.query("SELECT 1 FROM role_assignments WHERE staff_id = $1 AND active AND role IN ('DISBURSEMENT_OFFICER_1','DISBURSEMENT_OFFICER_2')", [p.staffId]);
    if (!ok.rowCount) throw invalid("Only an active Disbursement Officer can be placed in a zone.");
    if (p.zoneId) {
      const z = await liveZone(tx, p.zoneId);
      await tx.query(
        "INSERT INTO disbursement_officer_zones (staff_id, zone_id, reason, set_by, set_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (staff_id) DO UPDATE SET zone_id = EXCLUDED.zone_id, reason = EXCLUDED.reason, set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at",
        [p.staffId, p.zoneId, p.reason.trim(), actor.staffId, ctx.now],
      );
      await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "DISBURSEMENT_OFFICER_ZONE_SET", reason: p.reason.trim(), details: { staffId: p.staffId, zoneId: z.id, zone: z.name } });
    } else {
      await tx.query("DELETE FROM disbursement_officer_zones WHERE staff_id = $1", [p.staffId]);
      await audit(tx, ctx, { actorRole: "SUPER_ADMIN", action: "DISBURSEMENT_OFFICER_ZONE_SET", reason: p.reason.trim(), details: { staffId: p.staffId, zone: "From the state on their profile" } });
    }
  });
}
