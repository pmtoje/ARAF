/**
 * SeedFi Proceed with Reason (Dec 2026). Every request goes through SeedFi on ARAF; there is no offline route.
 * Pass: submitted as normal. Fair: submitted with the RM's justification. Fail: submitted with the RM's reason, and
 * each reviewer must concur before the request moves forward (otherwise only return or decline). An unavailable
 * result is never bypassed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "@/server/db";
import { audits, resetDb } from "./helpers";
import { act, ctxFor, openTaskOf } from "@/server/demo/scenario";
import { CREDIT_PERSON, TestBureau } from "@/server/demo/altphones-scenario";
import { applyConfig, createRetailCase, syntheticConfig } from "@/server/demo/retail-scenario";
import { setCreditBureauForTests } from "@/server/altphones/integrations";
import { currentLowScores, runRetailCreditCheck } from "@/server/domain/retail-credit";
import { submitApplication } from "@/server/domain/workflow";
import { retailReadiness, saveRetailDraft } from "@/server/domain/retail";
import { acknowledgeCreditException, creditExceptionFor, proceedWithReason } from "@/server/domain/credit-exception";
import { DomainError } from "@/server/errors";

const RM = "rm.bola@altbank.ng";
const REASON = "Customer settled the reported arrears last month; statements confirm steady inflows.";
const TL_DECISION = { reason: "Viable proposal; DSR within threshold.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true };
let bureau: TestBureau;

beforeEach(async () => {
  await resetDb();
  bureau = new TestBureau(700);
  setCreditBureauForTests(bureau);
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
});
afterEach(() => setCreditBureauForTests(undefined));

const app = async (id: string) => (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];
const draft = () => createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: 10_000_000_00, tenorMonths: 12, incomeBasisKobo: 10_000_000_00, proposedMonthlyKobo: 1_000_000_00, submit: false });
async function fails(p: Promise<unknown>, code?: string) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    if (code) expect((e as DomainError).code).toBe(code);
    return e as DomainError;
  }
  throw new Error("expected the call to fail");
}
/** A draft whose SeedFi result is in the given band, justified and submitted to the Team Lead. */
async function submittedWith(score: number) {
  const id = await draft();
  const rm = await ctxFor(RM);
  bureau.score = score;
  await runRetailCreditCheck(rm, id, "APPLICANT", CREDIT_PERSON);
  await proceedWithReason(rm, id, REASON, (q) => currentLowScores(q, id, rm.now));
  await submitApplication(rm, id, randomUUID());
  return id;
}

describe("SeedFi Proceed with Reason for Fair and Fail", () => {
  it.each([
    ["Fair", 536, "FAIR"],
    ["Fail", 500, "FAIL"],
  ])("a %s result keeps the draft open and needs a meaningful reason to submit", async (_label, score, outcome) => {
    const id = await draft();
    const rm = await ctxFor(RM);
    bureau.score = score;
    expect((await runRetailCreditCheck(rm, id, "APPLICANT", CREDIT_PERSON)).outcome).toBe(outcome);
    expect((await audits("CREDIT_CHECK_LOW_SCORE")).length).toBe(1);
    await expect(submitApplication(rm, id, randomUUID())).rejects.toThrow(/not ready/);
    expect((await retailReadiness(db, id, new Date())).blockers.join(" ")).toMatch(/Proceed with Reason/);
    await fails(proceedWithReason(rm, id, "please approve", (q) => currentLowScores(q, id, rm.now)), "VALIDATION");
    await fails(proceedWithReason(await ctxFor("tl.lagos@altbank.ng"), id, REASON, (q) => currentLowScores(q, id, rm.now)));
    await proceedWithReason(rm, id, REASON, (q) => currentLowScores(q, id, rm.now));
    await submitApplication(rm, id, randomUUID());
    expect((await app(id)).stage).toBe("TEAM_LEAD_REVIEW");
    const e = await creditExceptionFor(db, id);
    expect(e?.status).toBe("PENDING_REVIEW");
    expect(e?.failed_checks[0].outcome).toBe(outcome);
    // The original SeedFi result is never changed.
    expect((await db.query("SELECT outcome FROM credit_checks WHERE application_id = $1", [id])).rows[0].outcome).toBe(outcome);
  });

  it("a Pass needs no reason and has nothing to justify", async () => {
    const id = await draft();
    const rm = await ctxFor(RM);
    bureau.score = 700;
    expect((await runRetailCreditCheck(rm, id, "APPLICANT", CREDIT_PERSON)).outcome).toBe("PASS");
    expect(await currentLowScores(db, id, new Date())).toEqual([]);
    await fails(proceedWithReason(rm, id, REASON, (q) => currentLowScores(q, id, rm.now)), "GATE");
    await submitApplication(rm, id, randomUUID());
    expect(await creditExceptionFor(db, id)).toBeNull();
  });

  it("a Fair result goes through with the justification: no concurrence step, the reason stays visible", async () => {
    const id = await submittedWith(536);
    expect((await app(id)).stage).toBe("TEAM_LEAD_REVIEW");
    await act(id, "RECOMMEND", TL_DECISION);
    expect((await app(id)).stage).not.toBe("TEAM_LEAD_REVIEW");
    const e = await creditExceptionFor(db, id);
    expect(e?.rm_reason).toBe(REASON);
    expect(e?.tl_ack_at).toBeNull();
  });

  it("on a Fail the Team Lead must decide whether they concur before recording a decision; the RM cannot", async () => {
    const id = await submittedWith(500);
    const t = await openTaskOf(id);
    expect(t.stage).toBe("TEAM_LEAD_REVIEW");
    await expect(act(id, "RECOMMEND", TL_DECISION)).rejects.toThrow(/concur|acknowledge/i);
    await fails(acknowledgeCreditException(await ctxFor(RM), id, { acknowledged: true, recommendation: "PROCEED", remarks: "I vouch for this customer." }), "FORBIDDEN");
    expect((await db.query("SELECT count(*)::int AS n FROM notifications WHERE application_id = $1 AND title ILIKE '%exception%'", [id])).rows[0].n).toBeGreaterThan(0);
    await acknowledgeCreditException(await ctxFor(t.email!), id, { acknowledged: true, recommendation: "PROCEED", remarks: "Reviewed statements; arrears were settled." });
    await act(id, "RECOMMEND", TL_DECISION);
    expect((await app(id)).stage).not.toBe("TEAM_LEAD_REVIEW");
    expect((await creditExceptionFor(db, id))?.tl_recommendation).toBe("PROCEED");
  });

  it("without concurrence the request cannot move forward: it can only be returned or declined", async () => {
    const id = await submittedWith(500);
    const t = await openTaskOf(id);
    await acknowledgeCreditException(await ctxFor(t.email!), id, { acknowledged: true, recommendation: "RETURN", remarks: "The arrears are not evidenced; the RM should obtain proof." });
    await expect(act(id, "RECOMMEND", TL_DECISION)).rejects.toThrow(/did not concur/);
    expect((await app(id)).stage).toBe("TEAM_LEAD_REVIEW");
    await act(id, "RETURN", { reason: "Not concurring with the reason: obtain evidence that the arrears were settled." });
    expect((await app(id)).stage).toBe("INITIATOR_CORRECTION");
  });

  it("after a non-concurring return the reviewer can concur once the RM has reworked and resubmitted", async () => {
    const id = await submittedWith(500);
    const t0 = await openTaskOf(id);
    await acknowledgeCreditException(await ctxFor(t0.email!), id, { acknowledged: true, recommendation: "RETURN", remarks: "The arrears are not evidenced; the RM should obtain proof." });
    await act(id, "RETURN", { reason: "Not concurring with the reason: obtain evidence that the arrears were settled." });
    expect((await app(id)).stage).toBe("INITIATOR_CORRECTION");
    // The RM records fresh evidence and resubmits the request.
    const rm = await ctxFor(RM);
    await proceedWithReason(rm, id, "Proof that the reported arrears were settled is attached; the inflows remain steady.", (q) => currentLowScores(q, id, rm.now));
    await act(id, "RESUBMIT");
    const t1 = await openTaskOf(id);
    expect(t1.stage).toBe("TEAM_LEAD_REVIEW");
    // The earlier "do not concur" was cleared on rework, so the reviewer can now concur and move the request on.
    expect((await creditExceptionFor(db, id))?.tl_ack_at).toBeNull();
    await acknowledgeCreditException(await ctxFor(t1.email!), id, { acknowledged: true, recommendation: "PROCEED", remarks: "Fresh evidence reviewed; the arrears were settled." });
    await act(id, "RECOMMEND", TL_DECISION);
    expect((await app(id)).stage).not.toBe("TEAM_LEAD_REVIEW");
  });

  it("a non-concurring decline cannot be approved either", async () => {
    const id = await submittedWith(500);
    const t = await openTaskOf(id);
    await acknowledgeCreditException(await ctxFor(t.email!), id, { acknowledged: true, recommendation: "DECLINE", remarks: "Repayment behaviour does not support an exception." });
    await expect(act(id, "RECOMMEND", TL_DECISION)).rejects.toThrow(/can only be declined/);
  });

  it("a request returned for correction later in the process is not blocked again by its SeedFi result or its age", async () => {
    const id = await draft();
    const rm = await ctxFor(RM);
    bureau.score = 536; // Fair, accepted at submission with a justification
    await runRetailCreditCheck(rm, id, "APPLICANT", CREDIT_PERSON);
    await proceedWithReason(rm, id, REASON, (q) => currentLowScores(q, id, rm.now));
    await submitApplication(rm, id, randomUUID());
    // Looked at 45 days later (e.g. returned at the offer and contract pack stage): the old result still stands.
    const blockers = (await retailReadiness(db, id, new Date(Date.now() + 45 * 86_400_000))).blockers.join(" ");
    expect(blockers).not.toMatch(/SeedFi|offline/i);
  });

  it("a request whose BVN changed in a correction needs a new check for the new BVN", async () => {
    const id = await draft();
    const rm = await ctxFor(RM);
    await runRetailCreditCheck(rm, id, "APPLICANT", CREDIT_PERSON);
    await submitApplication(rm, id, randomUUID());
    expect((await retailReadiness(db, id, new Date())).blockers.join(" ")).not.toMatch(/SeedFi|BVN/);
    await act(id, "RETURN", { reason: "Please correct the customer's BVN on the request." });
    await saveRetailDraft(rm, id, { data: {}, bvn: "33333333333" });
    expect((await retailReadiness(db, id, new Date())).blockers.join(" ")).toMatch(/BVN for .* changed/);
  });

  it("an unavailable SeedFi result can never be bypassed with a reason", async () => {
    const id = await draft();
    const rm = await ctxFor(RM);
    bureau.fail = new Error("SeedFi timed out");
    expect((await runRetailCreditCheck(rm, id, "APPLICANT", CREDIT_PERSON)).outcome).toBe("UNAVAILABLE");
    await fails(proceedWithReason(rm, id, REASON, (q) => currentLowScores(q, id, rm.now)), "GATE");
    await expect(submitApplication(rm, id, randomUUID())).rejects.toThrow(/not ready/);
  });
});
