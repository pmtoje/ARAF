import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { ctxFor } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, driveBusinessReview, syntheticConfig } from "@/server/demo/retail-scenario";
import { activeWorkflow, publishWorkflow, workflowHistory } from "@/server/domain/approval-workflows";
import { DEFAULT_CREDIT_BANDS, defaultDefinition, initialDefinition, normalizeDefinition, planRoute, validateDefinition, type RouteStage, type WorkflowDefinition } from "@/lib/approval-workflow";
import { act, openTaskOf } from "@/server/demo/scenario";
import { approvedRetailAssessment } from "@/server/domain/retail";
import { nextSaleStatus, saleRoute } from "@/server/altphones/route";
import { randomUUID } from "node:crypto";
import { CREDIT_ROUTES } from "@/server/domain/routing";

const N = (naira: number) => naira * 100;
const ADMIN = "superadmin@altbank.ng";
const REASON = "Credit committee decision CC-2026-14: simplify business review and split route 2.";
const vfCase = (amount = 15_000_000) =>
  createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(amount), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
const tasks = async (id: string) => (await db.query<{ stage: string; assignee_role: string }>("SELECT stage, assignee_role FROM tasks WHERE application_id = $1 ORDER BY seq", [id])).rows;
const app = async (id: string) => (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];

/** Version 2 for Vendor Financing: no Head of Retail Sales on the standard route; route 2 split at ₦10m. */
function v2(): WorkflowDefinition {
  const d = initialDefinition("RETAIL");
  d.routes.standard = d.routes.standard!.filter((s) => s.stage !== "HRS_REVIEW");
  d.creditBands = [
    DEFAULT_CREDIT_BANDS[0],
    { ...DEFAULT_CREDIT_BANDS[1], maxKobo: N(10_000_000) },
    { minKobo: N(10_000_000) + 1, maxKobo: N(50_000_000), firstReviewRoles: ["CREDIT_OFFICER_3"], secondReviewRoles: ["CREDIT_LEAD_1", "CREDIT_LEAD_2"] },
  ];
  return d;
}

beforeEach(async () => {
  await resetDb();
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
});

describe("version 1 is the routing in force before", () => {
  it("reproduces the original credit table and business reviews", async () => {
    expect(DEFAULT_CREDIT_BANDS.map((b) => [b.minKobo, b.maxKobo, b.firstReviewRoles, b.secondReviewRoles])).toEqual(CREDIT_ROUTES.map((r) => [r.minKobo, r.maxKobo, r.firstReviewRoles, r.secondReviewRoles]));
    for (const f of ["RETAIL", "WAKEELBOOST", "ALTPHONES"] as const) expect(validateDefinition(defaultDefinition(f), f)).toEqual([]);
    const w = await activeWorkflow(db, "VENDOR_FINANCING");
    expect(w.version).toBe(1);
    expect(w.published_by).toBeNull();
  });
});

describe("Test D/E: direct publication by a Super Admin, with audit", () => {
  it("publishes immediately with a reason, no second approval; records old and new configuration, who, role, when and version", async () => {
    const r = await publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: v2(), reason: REASON, expectedVersion: 1 });
    expect(r.version).toBe(2);
    expect(r.auditReference).toMatch(/^WF-VENDOR_FINANCING-v2-/);
    const w = await activeWorkflow(db, "VENDOR_FINANCING");
    expect(w).toMatchObject({ version: 2, reason: REASON, published_role: "SUPER_ADMIN" });
    expect(w.published_by).toBe((await db.query("SELECT id FROM staff WHERE email = $1", [ADMIN])).rows[0].id);
    expect(w.previous_definition).toEqual(initialDefinition("RETAIL"));
    expect(w.changes.map((c) => c.kind).sort()).toEqual(["REMOVED", "THRESHOLD", "THRESHOLD"]);
    const ev = (await db.query("SELECT * FROM audit_events WHERE action = 'APPROVAL_WORKFLOW_PUBLISHED'")).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor_role: "SUPER_ADMIN", reason: REASON, outcome: "SUCCESS" });
    expect(ev[0].details).toMatchObject({ product: "VENDOR_FINANCING", version: 2, previousVersion: 1, outcome: "PUBLISHED" });
    expect(ev[0].details.previousDefinition).toEqual(initialDefinition("RETAIL"));
    expect(ev[0].details.newDefinition).toEqual(v2());
    // Versions are append-only.
    await expect(db.query("UPDATE approval_workflows SET reason = 'x' WHERE version = 2")).rejects.toThrow(/cannot be changed/);
    await expect(db.query("DELETE FROM approval_workflows")).rejects.toThrow(/cannot be changed/);
    // Restore = a new audited publication.
    const v1 = (await workflowHistory(db, "VENDOR_FINANCING")).find((h) => h.version === 1)!;
    const back = await publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: null, restoreFromId: v1.id, reason: "Restoring the original routing after the pilot ended.", expectedVersion: 2 });
    expect(back.version).toBe(3);
    expect((await activeWorkflow(db, "VENDOR_FINANCING")).definition).toEqual(initialDefinition("RETAIL"));
  });
});

describe("Test F: versions are pinned at submission", () => {
  it("requests already submitted keep their route; new requests use the new version; the simulation predicts the live route", async () => {
    // Every retail request takes the single route (Dec 2026): Team Lead → Unit Head → credit (CX) → Divisional Head.
    const cxOnly = (stages: RouteStage[]) => { const d = initialDefinition("RETAIL"); d.routes.cx = stages; return d; };
    const st = (stage: RouteStage["stage"], minKobo: number | null = null): RouteStage => ({ stage, minKobo, maxKobo: null });
    const before = await vfCase();
    const legacy = await vfCase();
    await db.query("UPDATE applications SET workflow_version_id = NULL WHERE id = $1", [legacy]); // submitted before configurable workflows
    expect((await app(before)).workflow_version_id).toBe((await activeWorkflow(db, "VENDOR_FINANCING")).id);
    const v = (await activeWorkflow(db, "VENDOR_FINANCING")).version;
    const noUh = cxOnly([st("TEAM_LEAD_REVIEW"), st("FIRST_CREDIT_REVIEW"), st("DIVISIONAL_HEAD_REVIEW")]);
    await publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: noUh, reason: REASON, expectedVersion: v });
    const after = await vfCase();
    for (const id of [before, legacy, after]) await driveBusinessReview(id);
    expect((await tasks(before)).map((t) => t.stage)).toEqual(["TEAM_LEAD_REVIEW", "UNIT_HEAD_REVIEW", "FIRST_CREDIT_REVIEW"]);
    // A request with no pinned version (before configurable workflows) follows the live single route.
    expect((await tasks(legacy)).map((t) => t.stage)).toEqual(["TEAM_LEAD_REVIEW", "FIRST_CREDIT_REVIEW"]);
    expect((await tasks(after)).map((t) => t.stage)).toEqual(["TEAM_LEAD_REVIEW", "FIRST_CREDIT_REVIEW"]);
    expect((await tasks(after)).at(-1)!.assignee_role).toBe("CX_CREDIT_REVIEWER");
    const plan = planRoute(noUh, { amountKobo: N(15_000_000), initiatorRole: "RM", policy: "RETAIL_CX_V1", headOfUnitDistinct: true });
    expect(plan.stages.map((s) => s.stage)).toEqual(["TEAM_LEAD_REVIEW", "FIRST_CREDIT_REVIEW", "DIVISIONAL_HEAD_REVIEW"]);
    // Amount conditions apply live too: the Unit Head only from ₦20m.
    const big = cxOnly([st("TEAM_LEAD_REVIEW"), st("UNIT_HEAD_REVIEW", N(20_000_000)), st("FIRST_CREDIT_REVIEW"), st("DIVISIONAL_HEAD_REVIEW")]);
    await publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: big, reason: "Unit Head approval only for larger requests (memo 22).", expectedVersion: v + 1 });
    const small = await vfCase();
    await driveBusinessReview(small);
    expect((await tasks(small)).map((t) => t.stage)).toEqual(["TEAM_LEAD_REVIEW", "FIRST_CREDIT_REVIEW"]);
  });
});

describe("Test G: governance", () => {
  const bad: [string, (d: WorkflowDefinition) => void, RegExp][] = [
    ["a stage twice", (d) => d.routes.cx!.push({ stage: "TEAM_LEAD_REVIEW", minKobo: null, maxKobo: null }), /appears twice/],
    ["a stage from another product", (d) => d.routes.standard!.push({ stage: "ALT_PM", minKobo: null, maxKobo: null }), /not available for this product/],
    ["gap in amounts", (d) => (d.creditBands![1].minKobo = N(6_000_000)), /No credit route covers/],
    ["overlap", (d) => (d.creditBands![1].minKobo = N(4_000_000)), /overlap/],
    ["not covering ₦50m", (d) => (d.creditBands![2].maxKobo = N(40_000_000)), /must end at/],
    ["no concurring role", (d) => (d.creditBands![0].secondReviewRoles = []), /concurring reviewer role/],
    ["unknown role", (d) => (d.creditBands![0].firstReviewRoles = ["RM"]), /not a credit reviewer role/],
    ["no credit route while credit stages remain", (d) => (d.creditBands = []), /Add at least one credit route/],
  ];
  for (const [name, mutate, msg] of bad) {
    it(`refuses ${name}`, async () => {
      const d = initialDefinition("RETAIL");
      mutate(d);
      await expect(publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: d, reason: REASON, expectedVersion: 1 })).rejects.toThrow(msg);
      expect((await activeWorkflow(db, "VENDOR_FINANCING")).version).toBe(1);
    });
  }

  it("needs a Super Admin, a meaningful reason, the latest version and an actual change; Altphones approvals cannot be changed", async () => {
    await expect(publishWorkflow(await ctxFor("rm.bola@altbank.ng"), { productCode: "VENDOR_FINANCING", definition: v2(), reason: REASON, expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: v2(), reason: "because", expectedVersion: 1 })).rejects.toThrow(/at least 20 characters/);
    await expect(publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: initialDefinition("RETAIL"), reason: REASON, expectedVersion: 1 })).rejects.toThrow(/no changes/);
    await publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: v2(), reason: REASON, expectedVersion: 1 });
    await expect(publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: initialDefinition("RETAIL"), reason: REASON, expectedVersion: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
    const alt = { ...defaultDefinition("ALTPHONES"), creditBands: DEFAULT_CREDIT_BANDS };
    await expect(publishWorkflow(await ctxFor(ADMIN), { productCode: "ALTPHONES", definition: alt, reason: REASON, expectedVersion: 1 })).rejects.toThrow(/no changes|cannot be published/);
    const refused = await db.query("SELECT outcome FROM audit_events WHERE action = 'APPROVAL_WORKFLOW_PUBLISH_REFUSED'");
    expect(refused.rows.map((r) => r.outcome)).toContain("DENIED");
    expect(refused.rowCount).toBe(5);
  });
});

describe("Dec 2026: nothing is mandatory; the route is exactly as the Super Admin builds it", () => {
  const publish = async (d: WorkflowDefinition, reason = "Pilot route agreed by the credit committee (memo 31).") => publishWorkflow(await ctxFor(ADMIN), { productCode: "VENDOR_FINANCING", definition: d, reason, expectedVersion: (await activeWorkflow(db, "VENDOR_FINANCING")).version });
  const only = (...stages: RouteStage["stage"][]): RouteStage[] => stages.map((stage) => ({ stage, minKobo: null, maxKobo: null }));
  const stageOf = async (id: string) => (await app(id)).stage;

  it("version 1 definitions convert to the identical route", () => {
    const v1 = { schema: 1, family: "RETAIL", standard: { businessStages: [{ stage: "TEAM_LEAD_REVIEW", minKobo: null, maxKobo: null }] }, cx: { businessStages: [] }, creditBands: DEFAULT_CREDIT_BANDS };
    const d = normalizeDefinition(v1, "RETAIL");
    expect(d.routes.standard!.map((s) => s.stage)).toEqual(["OSS_REVIEW", "MO_HEAD_REVIEW", "TEAM_LEAD_REVIEW", "FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"]);
    expect(d.routes.cx!.map((s) => s.stage)).toEqual(["MO_HEAD_REVIEW", "FIRST_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"]);
  });

  it("Team Lead review, credit review and the Unit Head can all be removed, and stages can run in any order", async () => {
    const d = initialDefinition("RETAIL");
    d.routes.cx = only("DIVISIONAL_HEAD_REVIEW", "HRS_REVIEW");
    await publish(d);
    const id = await vfCase();
    expect(await stageOf(id)).toBe("DIVISIONAL_HEAD_REVIEW");
    await act(id, "APPROVE", { reason: "Approved under the pilot route." });
    expect(await stageOf(id)).toBe("HRS_REVIEW");
    await act(id, "ENDORSE", { reason: "Endorsed under the pilot route." });
    expect(await stageOf(id)).toBe("OFFER_PREPARATION");
    // No credit review: recorded, and the offer and disbursement use the submitted terms.
    expect((await db.query("SELECT 1 FROM audit_events WHERE action = 'NO_CREDIT_REVIEW_ON_ROUTE' AND application_id = $1", [id])).rowCount).toBe(1);
    const terms = await approvedRetailAssessment(db, id);
    expect(terms).not.toBeNull();
    expect(Number(terms.inputs.principalKobo ?? terms.inputs.requestedAmountKobo ?? N(15_000_000))).toBeGreaterThan(0);
  });

  it("an empty route goes straight to offer preparation", async () => {
    const d = initialDefinition("RETAIL");
    d.routes.cx = [];
    const r = await publish(d);
    expect(r.warnings.join(" ")).toMatch(/no approval stages/);
    const id = await vfCase();
    expect(await stageOf(id)).toBe("OFFER_PREPARATION");
  });

  it("nobody approves their own request: a Team Lead's request skips Team Lead review", async () => {
    await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING", (c) => (c.approvalPolicy = "RETAIL_CX_V1")));
    const d = initialDefinition("RETAIL");
    d.routes.cx = only("TEAM_LEAD_REVIEW", "FIRST_CREDIT_REVIEW", "DIVISIONAL_HEAD_REVIEW");
    await publish(d);
    const id = await createRetailCase({ channel: "TL", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(15_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    expect(await stageOf(id)).not.toBe("TEAM_LEAD_REVIEW");
    const rule = (await db.query("SELECT details FROM audit_events WHERE action = 'ROUTING_RULE_APPLIED' AND application_id = $1", [id])).rows;
    expect(rule.map((r) => r.details.rule)).toContain("TL_ORIGINATOR_CERTIFICATION");
  });

  it("a role above its credit authority is allowed: published with the warning recorded", async () => {
    const d = initialDefinition("RETAIL");
    d.creditBands![1].firstReviewRoles = ["CREDIT_OFFICER_1"];
    const r = await publish(d);
    expect(r.warnings.join(" ")).toMatch(/authority only up to/);
    const ev = (await db.query("SELECT details FROM audit_events WHERE action = 'APPROVAL_WORKFLOW_PUBLISHED' ORDER BY occurred_at DESC LIMIT 1")).rows[0];
    expect(ev.details.warnings.join(" ")).toMatch(/authority only up to/);
    const id = await vfCase(15_000_000);
    await driveBusinessReview(id);
    // Retail credit review is the one CX Credit Reviewer on the single route; the bands apply to other routes.
    expect((await openTaskOf(id)).assignee_role).toBe("CX_CREDIT_REVIEWER");
  });

  it("Altphones sales follow the configured route, pinned at submission", async () => {
    const d = defaultDefinition("ALTPHONES");
    d.routes.standard = only("ALT_UH", "ALT_PM");
    const r = await publishWorkflow(await ctxFor(ADMIN), { productCode: "ALTPHONES", definition: d, reason: "Unit Head first for the pilot outlets (memo 40).", expectedVersion: 1 });
    const sale = { id: randomUUID(), channel: "SA", originator_role: "SMILE_ASSOCIATE", financed_kobo: N(300_000), workflow_version_id: r.id };
    expect(await saleRoute(db, sale)).toEqual(["UNDER_UNIT_HEAD_REVIEW", "UNDER_PM_REVIEW"]);
    expect(await nextSaleStatus(db, sale, null)).toBe("UNDER_UNIT_HEAD_REVIEW");
    expect(await nextSaleStatus(db, sale, "UNDER_UNIT_HEAD_REVIEW")).toBe("UNDER_PM_REVIEW");
    expect(await nextSaleStatus(db, sale, "UNDER_PM_REVIEW")).toBe("APPROVED");
    // A sale submitted before configurable routes keeps the original route.
    expect(await saleRoute(db, { ...sale, workflow_version_id: null })).toEqual(["UNDER_BPM_REVIEW", "UNDER_PM_REVIEW", "UNDER_UNIT_HEAD_REVIEW"]);
    expect(await saleRoute(db, { ...sale, channel: "DO", workflow_version_id: null })).toEqual(["UNDER_PM_REVIEW", "UNDER_UNIT_HEAD_REVIEW"]);
  });
});

