import { actAs } from "@/server/demo/scenario";
import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { act, ctxFor, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, recordFinal, syntheticConfig, vendorAccount } from "@/server/demo/retail-scenario";
import { saveRetailDraft } from "@/server/domain/retail";
import { stageLabel } from "@/server/domain/stages";

const N = (n: number) => n * 100;

async function addStaff(email: string, name: string, role: string) {
  const id = (await db.query("INSERT INTO staff (email, full_name, region, business_unit, status) VALUES ($1,$2,'LAGOS','Credit','ACTIVE') RETURNING id", [email, name])).rows[0].id;
  await db.query("INSERT INTO role_assignments (staff_id, role, active) VALUES ($1,$2,true)", [id, role]);
  return id as string;
}
const stages = async (id: string) => (await db.query("SELECT t.stage, s.email FROM tasks t LEFT JOIN staff s ON s.id = t.assignee_id WHERE application_id = $1 ORDER BY seq", [id])).rows as { stage: string; email: string | null }[];
const app = async (id: string) => (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];
const rules = async (id: string) => (await db.query("SELECT details->>'rule' AS rule, stage FROM audit_events WHERE application_id = $1 AND action = 'ROUTING_RULE_APPLIED' ORDER BY id", [id])).rows;

/** Vendor Financing on the CX policy, with the business's affordability settings. */
const cxConfig = (policy: "RETAIL_CX_V1" | "STANDARD" = "RETAIL_CX_V1") =>
  applyConfig(
    "VENDOR_FINANCING",
    syntheticConfig("VENDOR_FINANCING", (c) => {
      c.approvalPolicy = policy;
      for (const r of Object.values(c.profiles)) {
        if (!r) continue;
        r.dsr.maxPercent = "30";
        r.minTenorMonths = 12;
        r.maxTenorMonths = 36;
      }
    }),
  );
const vfCase = (channel: "RM" | "TL" | "UH") => createRetailCase({ channel, product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(2_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(200_000) });

beforeEach(async () => {
  await resetDb();
});

describe("RETAIL_CX_V1 approval chain", () => {
  it("RM-originated: Team Lead certification → Unit Head → CX credit review → Divisional Head → offer", async () => {
    await cxConfig();
    const id = await vfCase("RM");
    expect((await app(id)).approval_policy).toBe("RETAIL_CX_V1");
    expect((await openTaskOf(id)).stage).toBe("TEAM_LEAD_REVIEW");
    await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    expect((await openTaskOf(id)).stage).toBe("UNIT_HEAD_REVIEW");
    await act(id, "APPROVE", {});
    const cx = await openTaskOf(id);
    expect(cx).toMatchObject({ stage: "FIRST_CREDIT_REVIEW", email: "cx.one@altbank.ng" });
    expect(stageLabel(cx.stage, "RETAIL_CX_V1")).toBe("CX credit review");
    await recordFinal(id);
    await act(id, "APPROVE", { reason: "CX review: eligibility, documents and DSR verified." });
    expect((await openTaskOf(id)).stage).toBe("DIVISIONAL_HEAD_REVIEW");
    await act(id, "APPROVE", {});
    expect((await openTaskOf(id)).stage).toBe("OFFER_PREPARATION");
    const seen = (await stages(id)).map((s) => s.stage);
    expect(seen).toEqual(["TEAM_LEAD_REVIEW", "UNIT_HEAD_REVIEW", "FIRST_CREDIT_REVIEW", "DIVISIONAL_HEAD_REVIEW", "OFFER_PREPARATION"]);
    expect(seen).not.toContain("HRS_REVIEW");
    expect(seen).not.toContain("SECOND_CREDIT_REVIEW");
    expect((await app(id)).route).toBeNull(); // not routed by amount
  });

  it("Team Lead-originated: never certified by the originator; goes to independent CX credit review", async () => {
    await cxConfig();
    const id = await vfCase("TL");
    expect((await app(id)).initiator_role).toBe("TEAM_LEAD");
    expect((await openTaskOf(id)).stage).toBe("UNIT_HEAD_REVIEW");
    await act(id, "APPROVE", {});
    expect(await openTaskOf(id)).toMatchObject({ stage: "FIRST_CREDIT_REVIEW", email: "cx.one@altbank.ng" });
    expect((await stages(id)).map((s) => s.stage)).not.toContain("TEAM_LEAD_REVIEW");
    expect(await rules(id)).toEqual([{ rule: "TL_ORIGINATOR_CERTIFICATION", stage: "TEAM_LEAD_REVIEW" }]);
  });

  it("Unit Head-originated: moves forward to CX credit review, then the Divisional Head; never another Unit Head", async () => {
    await cxConfig();
    await addStaff("uh.two@altbank.ng", "Second Unit-Head", "UNIT_HEAD"); // even with another Unit Head available
    const id = await vfCase("UH");
    expect((await openTaskOf(id)).stage).toBe("FIRST_CREDIT_REVIEW");
    await recordFinal(id);
    await act(id, "APPROVE", { reason: "CX review: eligibility, documents and DSR verified." });
    expect(await openTaskOf(id)).toMatchObject({ stage: "DIVISIONAL_HEAD_REVIEW", email: "div.head@altbank.ng" });
    expect((await rules(id)).map((r) => r.rule)).toEqual(["UH_ORIGINATOR_CERTIFICATION", "UH_ORIGINATOR_UNIT_HEAD_STAGE"]);
    const seen = (await stages(id)).map((s) => s.stage);
    expect(seen).not.toContain("TEAM_LEAD_REVIEW");
    expect(seen).not.toContain("UNIT_HEAD_REVIEW");
  });

  it("holds the request in the exception queue when no CX Credit Reviewer is eligible; Super Admin rights never approve", async () => {
    await cxConfig();
    await db.query("UPDATE role_assignments SET active = false WHERE role = 'CX_CREDIT_REVIEWER'");
    const id = await vfCase("RM");
    await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    await act(id, "APPROVE", {}); // Unit Head
    const t = await openTaskOf(id);
    expect(t).toMatchObject({ stage: "FIRST_CREDIT_REVIEW", email: null });
    const admin = await ctxFor("superadmin@altbank.ng");
    await expect(actAs(admin, { taskId: t.id, action: "APPROVE", idempotencyKey: randomUUID() })).rejects.toBeTruthy();
    expect((await db.query("SELECT 1 FROM audit_events WHERE application_id = $1 AND action = 'TASK_UNASSIGNED_NO_ELIGIBLE_STAFF'", [id])).rowCount).toBe(1);
  });

  it("CX can return to the initiator; the Unit Head can reject", async () => {
    await cxConfig();
    const id = await vfCase("TL");
    await act(id, "APPROVE", {}); // Unit Head
    await act(id, "RETURN", { reason: "Add the latest bank statement page." });
    expect((await openTaskOf(id)).stage).toBe("INITIATOR_CORRECTION");
    const id2 = await vfCase("RM");
    await act(id2, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    expect((await openTaskOf(id2)).stage).toBe("UNIT_HEAD_REVIEW");
    await act(id2, "REJECT", { reason: "Concentration risk in this sector." });
    expect((await app(id2)).status).toBe("REJECTED");
  });

  it("a CX reviewer's correction returns to the same CX reviewer when the initiator resubmits", async () => {
    await cxConfig();
    const cx = (await db.query("SELECT id FROM staff WHERE email = 'cx.one@altbank.ng'")).rows[0].id as string;
    const id = await vfCase("TL");
    await act(id, "APPROVE", {}); // Unit Head
    expect((await openTaskOf(id)).stage).toBe("FIRST_CREDIT_REVIEW");
    await act(id, "RETURN", { reason: "Add the latest bank statement page." });
    expect((await openTaskOf(id)).stage).toBe("INITIATOR_CORRECTION");
    await act(id, "RESUBMIT");
    const back = await openTaskOf(id);
    expect(back.stage).toBe("FIRST_CREDIT_REVIEW");
    expect(back.email).toBe("cx.one@altbank.ng");
    expect((await app(id)).first_reviewer_id).toBe(cx);
  });

  it("a Divisional Head return goes to the initiator; the resubmission goes straight back to that Divisional Head", async () => {
    await cxConfig();
    const id = await vfCase("RM");
    await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    await act(id, "APPROVE"); // Unit Head (before the CX review)
    await recordFinal(id);
    await act(id, "APPROVE", { reason: "CX review: eligibility, documents and DSR verified." });
    expect((await openTaskOf(id)).stage).toBe("DIVISIONAL_HEAD_REVIEW");
    await act(id, "RETURN", { reason: "Correct the customer's address." });
    expect(await openTaskOf(id)).toMatchObject({ stage: "INITIATOR_CORRECTION", email: "rm.bola@altbank.ng" });
    await act(id, "RESUBMIT");
    const back = await openTaskOf(id);
    expect(back).toMatchObject({ stage: "DIVISIONAL_HEAD_REVIEW", email: "div.head@altbank.ng" });
    // Nothing earlier is re-run: the business and credit approvals stand.
    const inv = await db.query("SELECT count(*)::int AS n FROM decisions WHERE application_id = $1 AND invalidated_at IS NOT NULL", [id]);
    expect(inv.rows[0].n).toBe(0);
  });

  it("a vendor account change on resubmission goes straight back to the CX reviewer who returned it", async () => {
    await cxConfig();
    const cx = (await db.query("SELECT id FROM staff WHERE email = 'cx.one@altbank.ng'")).rows[0].id as string;
    const id = await vfCase("TL");
    await act(id, "APPROVE", {}); // Unit Head
    await act(id, "RETURN", { reason: "Use the vendor's other verified account" });
    const motors = await vendorAccount("Synthetic Motors Ltd");
    await saveRetailDraft(await ctxFor("tl.lagos@altbank.ng"), id, { data: { vendorId: motors.vendor_id, vendorAccountId: motors.account_id } });
    const res = await act(id, "RESUBMIT");
    expect(res.message).toMatch(/changed: .*beneficiary account/);
    // Straight back to the CX reviewer who returned it (the Unit Head approval stands).
    const back = await openTaskOf(id);
    expect(back.stage).toBe("FIRST_CREDIT_REVIEW");
    expect(back.email).toBe("cx.one@altbank.ng");
    expect((await app(id)).first_reviewer_id).toBe(cx);
  });

  it("a stale Head-of-Unit id from an invalidated cycle never strands the only Unit Head", async () => {
    await cxConfig();
    const id = await vfCase("TL");
    const uh = await openTaskOf(id);
    expect(uh.stage).toBe("UNIT_HEAD_REVIEW");
    // Simulate a value left by an older build at the credit Unit Head stage, with no Head-of-Unit stage ever run.
    await db.query("UPDATE applications SET hou_id = $2 WHERE id = $1", [id, uh.assignee_id]);
    // The Unit Head returns it; a resubmission always goes back to the person who returned it.
    await act(id, "RETURN", { reason: "Use the vendor's other verified account" });
    const motors = await vendorAccount("Synthetic Motors Ltd");
    await saveRetailDraft(await ctxFor("tl.lagos@altbank.ng"), id, { data: { vendorId: motors.vendor_id, vendorAccountId: motors.account_id } });
    await act(id, "RESUBMIT");
    // The stale value does not exclude the only Unit Head, so it lands back with them.
    expect(await openTaskOf(id)).toMatchObject({ stage: "UNIT_HEAD_REVIEW", assignee_id: uh.assignee_id });
  });

  it("every retail request takes the single route, even when the product is still set to the standard chain", async () => {
    await cxConfig("STANDARD");
    const id = await vfCase("RM");
    expect((await app(id)).approval_policy).toBe("RETAIL_CX_V1");
    await act(id, "RECOMMEND", { reason: "Analysis verified; recommended.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    expect((await openTaskOf(id)).stage).toBe("UNIT_HEAD_REVIEW");
    expect((await app(await vfCase("TL"))).approval_policy).toBe("RETAIL_CX_V1");
  });

  it("the CX reviewer can return the request to the Unit Head; once cleared it comes straight back to the same CX reviewer", async () => {
    await cxConfig();
    const id = await vfCase("RM");
    await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    const uh = (await openTaskOf(id)).email;
    await act(id, "APPROVE", {});
    expect((await openTaskOf(id)).email).toBe("cx.one@altbank.ng");
    await expect(act(id, "RETURN_TO_UH", {})).rejects.toBeTruthy(); // a reason is required
    await act(id, "RETURN_TO_UH", { reason: "The business address does not match the visit report." });
    expect(await openTaskOf(id)).toMatchObject({ stage: "UNIT_HEAD_REVIEW", email: uh });
    const inv = (await db.query("SELECT invalidated_reason FROM decisions WHERE application_id = $1 AND stage = 'UNIT_HEAD_REVIEW' AND action = 'APPROVE'", [id])).rows;
    expect(inv[0].invalidated_reason).toMatch(/Returned to the Unit Head/);
    await act(id, "APPROVE", {});
    expect(await openTaskOf(id)).toMatchObject({ stage: "FIRST_CREDIT_REVIEW", email: "cx.one@altbank.ng" });
  });

  it("before the CX review, a Unit Head return goes to the RM", async () => {
    await cxConfig();
    const id = await vfCase("RM");
    await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    await act(id, "RETURN", { reason: "Attach the signed call memo." });
    expect(await openTaskOf(id)).toMatchObject({ stage: "INITIATOR_CORRECTION", email: "rm.bola@altbank.ng" });
    await act(id, "RESUBMIT");
    expect((await openTaskOf(id)).stage).toBe("UNIT_HEAD_REVIEW");
  });

  it("the Unit Head can suggest a lower amount before the CX review, never a higher one, and it caps the CX assessment", async () => {
    await cxConfig();
    const id = await vfCase("RM");
    await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    await expect(act(id, "PROPOSE_AMOUNT", { reason: "Pending facility elsewhere (CRMS).", proposedAmountKobo: N(2_500_000) })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(act(id, "PROPOSE_AMOUNT", { reason: "Pending facility elsewhere (CRMS).", proposedAmountKobo: N(2_000_000) })).rejects.toMatchObject({ code: "VALIDATION" });
    await act(id, "PROPOSE_AMOUNT", { reason: "Pending facility elsewhere (CRMS).", proposedAmountKobo: N(1_500_000) });
    expect((await openTaskOf(id)).stage).toBe("AMOUNT_CONFIRMATION");
    await act(id, "ACCEPT_AMOUNT", {});
    expect((await openTaskOf(id)).stage).toBe("UNIT_HEAD_REVIEW");
    await act(id, "APPROVE", {});
    expect((await openTaskOf(id)).stage).toBe("FIRST_CREDIT_REVIEW");
    await expect(recordFinal(id, { principalKobo: N(2_000_000) })).rejects.toMatchObject({ fields: { principalKobo: expect.stringMatching(/cannot be higher/) } });
    await recordFinal(id, { principalKobo: N(1_500_000) });
  });

  it("only WakeelBoost may be requested at ₦50m; other products must be below it", async () => {
    await cxConfig();
    await expect(createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(50_000_000), tenorMonths: 12, incomeBasisKobo: N(500_000_000), proposedMonthlyKobo: N(1_000_000) })).rejects.toMatchObject({
      fields: { requestedAmountKobo: expect.stringMatching(/Only WakeelBoost/) },
    });
  });
});
