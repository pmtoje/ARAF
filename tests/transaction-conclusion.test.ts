/** Super Admin confirms the conclusion of a completed transaction: it shows as booked and closed. Synthetic data only. */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { ctxFor, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, approveRetailTemplates, createRetailCase, driveBusinessReview, driveCredit, driveToBooking, payAndReconcile, syntheticConfig } from "@/server/demo/retail-scenario";
import { generateClosingDocuments } from "@/server/domain/closing-docs";
import { confirmTransactionConclusion } from "@/server/domain/retail-ops";
import { bookedRequests } from "@/server/domain/views";

const N = (n: number) => n * 100;
const SA = "superadmin@altbank.ng";
const app = async (id: string) => (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];

beforeEach(async () => {
  await resetDb();
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
});

/** A booked and disbursed request, then confirmed completed (the end of the process on either disbursement flow). */
async function completed() {
  const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
  await approveRetailTemplates();
  await driveBusinessReview(id);
  await driveCredit(id);
  await generateClosingDocuments(id);
  await driveToBooking(id);
  if ((await openTaskOf(id))?.stage === "PAYMENT_RECONCILIATION") await payAndReconcile(id);
  return id;
}
const markCompleted = (id: string) => db.query("UPDATE tasks SET status = 'COMPLETED', completed_at = now() WHERE application_id = $1 AND status = 'OPEN'; ", [id]).then(() => db.query("UPDATE applications SET stage = 'COMPLETED', status = 'COMPLETED', completed_at = now() WHERE id = $1", [id]));

describe("confirm transaction conclusion", () => {
  it("a Super Admin closes a completed transaction: booked and closed, audited, facility left open for repayment", async () => {
    const id = await completed();
    // Not yet completed: refused.
    await expect(confirmTransactionConclusion(await ctxFor(SA), id, "All steps confirmed.")).rejects.toMatchObject({ code: "GATE" });
    await markCompleted(id);
    // Only a Super Admin.
    await expect(confirmTransactionConclusion(await ctxFor("rm.bola@altbank.ng"), id, "All steps confirmed.")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(confirmTransactionConclusion(await ctxFor(SA), id, "ok")).rejects.toMatchObject({ code: "VALIDATION" });
    const facBefore = (await db.query("SELECT status FROM facilities WHERE application_id = $1", [id])).rows[0].status;

    await confirmTransactionConclusion(await ctxFor(SA), id, "Disbursement and documents confirmed; concluding.");
    const a = await app(id);
    expect(a).toMatchObject({ stage: "CLOSED", status: "CLOSED" });
    expect(a.closed_at).toBeTruthy();
    const row = (await bookedRequests(db, {})).find((r: { id: string }) => r.id === id);
    expect(row?.status).toBe("CLOSED"); // listed under Closed on Booked Requests
    expect((await db.query("SELECT status FROM facilities WHERE application_id = $1", [id])).rows[0].status).toBe(facBefore);
    const au = (await db.query("SELECT reason, details FROM audit_events WHERE application_id = $1 AND action = 'TRANSACTION_CONCLUSION_CONFIRMED'", [id])).rows;
    expect(au).toHaveLength(1);
    expect(au[0].reason).toMatch(/concluding/);
    // Twice: refused.
    await expect(confirmTransactionConclusion(await ctxFor(SA), id, "Again, by mistake.")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("a completed request with no booking or disbursement recorded cannot be shown as booked", async () => {
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    await markCompleted(id);
    await expect(confirmTransactionConclusion(await ctxFor(SA), id, "Trying to close it.")).rejects.toThrow(/No booking and disbursement/);
    expect((await app(id)).stage).toBe("COMPLETED");
  });
});
