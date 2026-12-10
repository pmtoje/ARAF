import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { act, approveFirstReview, appRow, createSubmittedCase, ctxFor, openTaskOf } from "@/server/demo/scenario";
import { caseAccess } from "@/server/domain/access";
import { grantRole } from "@/server/domain/admin";
import { ROLE_LABELS } from "@/server/domain/roles";
import { wakeelboostAccess } from "@/server/wakeelboost/views";

const N = (naira: number) => naira * 100;
const ADMIN = "superadmin@altbank.ng";
const sid = async (email: string) => (await db.query("SELECT id FROM staff WHERE email = $1", [email])).rows[0].id as string;
async function addStaff(email: string, name: string) {
  return (await db.query("INSERT INTO staff (email, full_name, region, business_unit, status) VALUES ($1,$2,'LAGOS','Payments and Collections','ACTIVE') RETURNING id", [email, name])).rows[0].id as string;
}

/** A WakeelBoost request driven to the Unit Head step. */
async function wakeelAtUnitHead() {
  const id = await createSubmittedCase({ initiator: "RM", amountKobo: N(1_000_000) });
  await act(id, "ENDORSE", {});
  await approveFirstReview(id);
  const app = await appRow(id);
  await act(id, app.route === 1 ? "APPROVE" : "PROCEED", {});
  return id;
}

beforeEach(resetDb);

describe("Unit Head split (WakeelBoost merger)", () => {
  it("two roles: Unit Head – Retail Sales and Unit Head – Payments and Collections", () => {
    expect(ROLE_LABELS.UNIT_HEAD).toBe("Unit Head – Retail Sales");
    expect(ROLE_LABELS.UNIT_HEAD_PAYMENTS_COLLECTIONS).toBe("Unit Head – Payments and Collections");
  });

  it("every WakeelBoost request goes to a Payments and Collections Unit Head, the one with the fewest open requests", async () => {
    const two = await addStaff("uh.pc2@altbank.ng", "Second Payments-Collections");
    await db.query("INSERT INTO role_assignments (staff_id, role, active) VALUES ($1,'UNIT_HEAD_PAYMENTS_COLLECTIONS',true)", [two]);
    const got: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await wakeelAtUnitHead();
      const t = await openTaskOf(id);
      expect([t.stage, t.assignee_role]).toEqual(["UNIT_HEAD_REVIEW", "UNIT_HEAD_PAYMENTS_COLLECTIONS"]);
      got.push(t.email!);
    }
    expect(got.filter((e) => e === "uh.pc@altbank.ng")).toHaveLength(2);
    expect(got.filter((e) => e === "uh.pc2@altbank.ng")).toHaveLength(2);
    expect(got).not.toContain("unit.head@altbank.ng");
    // The Payments and Collections Unit Head approves; the request moves on to the Divisional Head.
    const id = await wakeelAtUnitHead();
    await act(id, "APPROVE", {});
    expect((await openTaskOf(id)).stage).toBe("DIVISIONAL_HEAD_REVIEW");
  });

  it("with no Payments and Collections Unit Head the request waits unassigned; never a Retail Sales Unit Head", async () => {
    await db.query("UPDATE role_assignments SET active = false WHERE role = 'UNIT_HEAD_PAYMENTS_COLLECTIONS'");
    const id = await wakeelAtUnitHead();
    const t = await openTaskOf(id);
    expect(t.stage).toBe("UNIT_HEAD_REVIEW");
    expect(t.assignee_id).toBeNull();
  });

  it("requests waiting with a Retail Sales Unit Head move to Payments and Collections when that role is granted", async () => {
    await db.query("UPDATE role_assignments SET active = false WHERE role = 'UNIT_HEAD_PAYMENTS_COLLECTIONS'");
    const id = await wakeelAtUnitHead();
    // As it was before the split: the WakeelBoost request sits with the (now Retail Sales) Unit Head.
    const uh = await sid("unit.head@altbank.ng");
    await db.query("UPDATE tasks SET assignee_id = $2, assignee_role = 'UNIT_HEAD' WHERE application_id = $1 AND status = 'OPEN'", [id, uh]);
    const pc = await addStaff("uh.pc.new@altbank.ng", "New Payments-Collections");
    await grantRole(await ctxFor(ADMIN), { staffId: pc, role: "UNIT_HEAD_PAYMENTS_COLLECTIONS" });
    const t = await openTaskOf(id);
    expect([t.stage, t.email, t.assignee_role]).toEqual(["UNIT_HEAD_REVIEW", "uh.pc.new@altbank.ng", "UNIT_HEAD_PAYMENTS_COLLECTIONS"]);
    const moved = (await db.query("SELECT 1 FROM audit_events WHERE application_id = $1 AND action = 'TASK_REASSIGNED' AND details->>'method' = 'ROLE_SPLIT'", [id])).rowCount;
    expect(moved).toBe(1);
  });

  it("WakeelBoost views follow Payments and Collections; a Retail Sales Unit Head is no WakeelBoost reviewer", async () => {
    const id = await createSubmittedCase({ initiator: "RM", amountKobo: N(1_000_000) });
    const pc = await sid("uh.pc@altbank.ng");
    const retailUh = await sid("unit.head@altbank.ng");
    expect((await caseAccess(db, pc, id)).capacities).toContain("PAYMENTS_COLLECTIONS");
    expect((await caseAccess(db, retailUh, id)).capacities).not.toContain("PAYMENTS_COLLECTIONS");
    expect(await wakeelboostAccess(db, pc)).toMatchObject({ oversight: true, reviewer: true });
    expect((await wakeelboostAccess(db, retailUh)).reviewer).toBe(false);
  });
});
