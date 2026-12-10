/**
 * A credit approver (Second Credit Reviewer, Unit Head, Divisional Head) proposes a LOWER amount with a reason;
 * the RM confirms with the customer (accept or decline); the request returns to the proposer. An accepted amount
 * becomes the approved terms (offer, schedule and booking use it).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { act, ctxFor, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, approveRetailTemplates, createRetailCase, driveToBooking, recordFinal, staffId, syntheticConfig } from "@/server/demo/retail-scenario";
import { approvedRetailAssessment } from "@/server/domain/retail";
import { amountProposals } from "@/server/domain/amount-proposals";
import { performTaskAction } from "@/server/domain/workflow";
import { key } from "./helpers";

beforeEach(resetDb);

const N = (n: number) => n * 100;
const vf = () => applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
const principalOf = async (id: string) => Number((await approvedRetailAssessment(db, id))!.inputs.principalKobo);

/** A ₦10m request driven to the Unit Head. */
async function atUnitHead() {
  await vf();
  const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
  // Single retail route: Team Lead, then the Unit Head (before credit).
  await act(id, "RECOMMEND", { reason: "Viable proposal; DSR within threshold.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
  const t = await openTaskOf(id);
  expect(t.stage).toBe("UNIT_HEAD_REVIEW");
  return { id, uh: t.email! };
}

describe("proposing a lower amount", () => {
  it("the Unit Head proposes ₦6m; the RM accepts; it returns to the same Unit Head and the new amount carries to booking", async () => {
    const { id, uh } = await atUnitHead();
    await act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(6_000_000), reason: "Pending ₦4m facility with another bank on CRMS." });
    const rmTask = await openTaskOf(id);
    expect(rmTask.stage).toBe("AMOUNT_CONFIRMATION");
    expect(rmTask.email).toBe("rm.bola@altbank.ng");
    const [p] = await amountProposals(db, id);
    expect(p).toMatchObject({ status: "PENDING", stage: "UNIT_HEAD_REVIEW" });
    expect(Number(p.to_kobo)).toBe(N(6_000_000));

    await act(id, "ACCEPT_AMOUNT", { reason: "Customer agreed by phone." });
    const back = await openTaskOf(id);
    expect(back.stage).toBe("UNIT_HEAD_REVIEW");
    expect(back.email).toBe(uh);
    expect((await amountProposals(db, id))[0].status).toBe("ACCEPTED");

    // Single retail route: the accepted amount caps the credit review that follows.
    await act(id, "APPROVE");
    expect((await openTaskOf(id)).stage).toBe("FIRST_CREDIT_REVIEW");
    await recordFinal(id, { principalKobo: N(6_000_000) });
    await act(id, "APPROVE", { reason: "Credit review: eligibility, documents and DSR verified (synthetic)." });
    expect(await principalOf(id)).toBe(N(6_000_000));
    await act(id, "APPROVE");
    expect((await openTaskOf(id)).stage).toBe("OFFER_PREPARATION");
    await approveRetailTemplates();
    await driveToBooking(id);
    const fac = (await db.query("SELECT principal_kobo FROM facilities WHERE application_id = $1", [id])).rows[0];
    expect(Number(fac.principal_kobo)).toBe(N(6_000_000));
  });

  it("the RM declines with a reason: back to the Unit Head at the original amount", async () => {
    const { id, uh } = await atUnitHead();
    await act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(5_000_000), reason: "Exposure elsewhere; reduce to ₦5m." });
    await expect(act(id, "DECLINE_AMOUNT", { reason: "" })).rejects.toThrow(/reason/i);
    await act(id, "DECLINE_AMOUNT", { reason: "Customer needs the full amount for the order." });
    const back = await openTaskOf(id);
    expect(back.stage).toBe("UNIT_HEAD_REVIEW");
    expect(back.email).toBe(uh);
    const [p] = await amountProposals(db, id);
    expect(p).toMatchObject({ status: "DECLINED", decision_note: "Customer needs the full amount for the order." });
    const audit = (await db.query("SELECT action FROM audit_events WHERE application_id = $1 AND action LIKE 'AMOUNT_%' ORDER BY id", [id])).rows.map((r) => r.action);
    expect(audit).toEqual(["AMOUNT_PROPOSED", "AMOUNT_PROPOSAL_DECLINED"]);
  });

  it("only lower, with a reason, by the credit approver holding the task; never by the RM", async () => {
    const { id } = await atUnitHead();
    await expect(act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(10_000_000), reason: "Same amount should be refused." })).rejects.toThrow(/must be lower than/);
    await expect(act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(12_000_000), reason: "Higher amount should be refused." })).rejects.toThrow(/must be lower than/);
    await expect(act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(6_000_000), reason: "short" })).rejects.toThrow(/Explain why the amount/);
    const t = await openTaskOf(id);
    const rm = await ctxFor("rm.bola@altbank.ng");
    await expect(performTaskAction(rm, { taskId: t.id, action: "PROPOSE_AMOUNT", proposedAmountKobo: N(6_000_000), reason: "RM tries to propose a new amount.", idempotencyKey: key() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await openTaskOf(id)).stage).toBe("UNIT_HEAD_REVIEW");
    void staffId;
  });

  it("after an accepted ₦6m, a later proposal must be lower than ₦6m", async () => {
    const { id } = await atUnitHead();
    await act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(6_000_000), reason: "Pending facility elsewhere (CRMS)." });
    await act(id, "ACCEPT_AMOUNT");
    await expect(act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(8_000_000), reason: "Trying to go back up again." })).rejects.toThrow(/must be lower than/);
    await act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(4_000_000), reason: "Further reduction after review." });
    await act(id, "ACCEPT_AMOUNT");
    expect((await amountProposals(db, id)).map((x) => [x.status, Number(x.to_kobo)])).toContainEqual(["ACCEPTED", N(4_000_000)]);
  });
});
