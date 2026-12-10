import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { act, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, syntheticConfig } from "@/server/demo/retail-scenario";
import { facilityState } from "@/server/domain/facility-timeline";

async function cxCase() {
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING", (c) => {
    c.approvalPolicy = "RETAIL_CX_V1";
    for (const r of Object.values(c.profiles)) {
      if (!r) continue;
      r.dsr.maxPercent = "30";
      r.minTenorMonths = 12;
      r.maxTenorMonths = 36;
    }
  }));
  const app = await createRetailCase({ channel: "TL", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: 2_000_000_00, tenorMonths: 12, incomeBasisKobo: 10_000_000_00, proposedMonthlyKobo: 200_000_00 });
  await act(app, "APPROVE", {}); // the Unit Head approves before the CX reviewer (bank process flow, Dec 2026)
  return app;
}

beforeEach(async () => {
  await resetDb();
});

describe("Facility Timeline", () => {
  it("says where the facility is, who has it and what happens next", async () => {
    const id = await cxCase();
    const s = (await facilityState(db, id, new Date()))!;
    expect(s).toMatchObject({ stage: "FIRST_CREDIT_REVIEW", stageLabel: "CX credit review", finished: false, owner: { kind: "PERSON", name: "Ada CX-Reviewer" } });
    expect(s.nextAction.length).toBeGreaterThan(5);
    expect(s.stages.at(-1)).toMatchObject({ stage: "FIRST_CREDIT_REVIEW", open: true, visits: 1 });
  });

  it("explains delays: a return, an unassigned task, a breached service time, a suspension", async () => {
    const id = await cxCase();
    await act(id, "RETURN", { reason: "Add the latest bank statement page." });
    let s = (await facilityState(db, id, new Date()))!;
    expect(s.delay.map((d) => d.reason)).toEqual([expect.stringMatching(/Returned by Ada CX-Reviewer at CX credit review: Add the latest bank statement page/)]);
    expect(s.counts.returns).toBe(1);
    const t = await openTaskOf(id);
    await db.query("INSERT INTO service_targets (stage, target_hours) VALUES ('INITIATOR_CORRECTION', 4) ON CONFLICT (stage) DO UPDATE SET target_hours = 4");
    s = (await facilityState(db, id, new Date(Date.now() + 6 * 3_600_000)))!;
    expect(s.sla).toMatchObject({ targetHours: 4, breached: true });
    expect(s.delay.some((d) => /Past the 4-hour service time/.test(d.reason))).toBe(true);
    await db.query("UPDATE tasks SET assignee_id = NULL WHERE id = $1", [t.id]);
    s = (await facilityState(db, id, new Date()))!;
    expect(s.owner.kind).toBe("NONE");
    expect(s.delay.some((d) => /nobody assigned/.test(d.reason))).toBe(true);
    await db.query("UPDATE applications SET suspended_at = now(), suspension_reason = 'Fraud review' WHERE id = $1", [id]);
    s = (await facilityState(db, id, new Date()))!;
    expect(s.delay[0]).toMatchObject({ reason: "Suspended: Fraud review.", tone: "danger" });
  });
});
