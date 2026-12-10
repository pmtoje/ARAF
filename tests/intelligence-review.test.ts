// ARAF Intelligence auto-review: Go / Justify / Fix at submission, the review report, the reviewer's gate, the RM's
// justification, the Unit Head exception and resubmission. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { setCreditBureauForTests } from "@/server/altphones/integrations";
import { TestBureau } from "@/server/demo/altphones-scenario";
import { act, ctxFor, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, passRetailCreditChecks, syntheticConfig } from "@/server/demo/retail-scenario";
import { randomUUID } from "node:crypto";
import { makePdf } from "@/server/demo/scenario";
import { uploadDocument } from "@/server/domain/documents";
import { submitApplication } from "@/server/domain/workflow";
import { config } from "@/server/config";
import { setPericulumFetchForTests } from "@/server/integrations/periculum/client";
import { fixtureFetch, resetFixtureVendor } from "@/server/integrations/periculum/fixtures";
import { processStatementAnalysis } from "@/server/domain/statement-analysis";
import { processBureauChecks } from "@/server/domain/bureau-check";
import { addDaysToDateString, lagosDate } from "@/server/time";
import { decideIntelligenceException, latestReview, requestIntelligenceException, reviewView, submitJustifications } from "@/server/domain/intelligence-review";

const N = (n: number) => n * 100;
const RM = "rm.bola@altbank.ng";
const UH = "unit.head@altbank.ng";
const staff = async (email: string) => (await db.query("SELECT id FROM staff WHERE email = $1", [email])).rows[0].id as string;
const app = async (id: string) => (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];
const STATEMENT = (extra = "") => `PERICULUM-FIXTURE bank=Sterling Bank;account=0123456789;name=AMINA BELLO;kind=BUSINESS;turnover=12000000;months=12;start=2025-12${extra}`;
async function runWorker(start = new Date(), ticks = 12) {
  let t = start.getTime();
  for (let i = 0; i < ticks; i++) {
    t += config.periculum.pollIntervalMs + 1000;
    await processStatementAnalysis(new Date(t));
    await processBureauChecks(new Date(t));
    const busy = Number((await db.query("SELECT count(*) AS n FROM fi_statements WHERE status IN ('PENDING','SUBMITTING','SUBMISSION_UNCERTAIN','UPLOADED','PROCESSING')")).rows[0].n);
    if (!busy) break;
  }
}
const vf = (o: Partial<Parameters<typeof createRetailCase>[0]> = {}) =>
  createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000), ...o });

beforeEach(async () => {
  await resetDb();
  await db.query("UPDATE feature_switches SET enabled = true WHERE key = 'ARAF_AUTO_REVIEW'");
  setCreditBureauForTests(new TestBureau(700));
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
});
afterEach(() => setCreditBureauForTests(undefined));

describe("ARAF Intelligence auto-review", () => {
  it("Go: every check passes at submission; the request carries on and the report is on the request", async () => {
    const id = await vf();
    const r = (await latestReview(db, id))!;
    expect(r).toMatchObject({ run_no: 1, trigger: "SUBMITTED", verdict: "GO", returned: false });
    expect(r.items).toEqual([]);
    const outcome = (k: string) => r.checks.find((c) => c.key === k)?.outcome;
    expect(outcome("SEEDFI")).toBe("GO");
    expect(outcome("DSR")).toBe("GO");
    expect(outcome("POLICY")).toBe("GO");
    expect(outcome("DUPLICATE")).toBe("GO");
    expect(outcome("STATEMENT_RISK")).toBe("NOT_AVAILABLE"); // Periculum is off in this test
    // The documents against the calculator: the statement period is checked at once; income waits for Periculum.
    const f = (k: string) => r.findings.find((x) => x.key === k);
    expect(f("STATEMENT_PERIOD")).toMatchObject({ level: "OK", area: "Documents" });
    expect(f("INCOME")).toMatchObject({ level: "NA", documents: null });
    expect((await openTaskOf(id)).stage).not.toBe("INITIATOR_CORRECTION");
    // Within 5 minutes of submission (it runs in the submission itself).
    const view = (await reviewView(db, id, await staff(RM)))!;
    expect(view.minutesAfterSubmission).toBeLessThan(5);
    expect(view.canJustify).toBe(false);
    expect((await db.query("SELECT 1 FROM audit_events WHERE application_id = $1 AND action = 'INTELLIGENCE_REVIEW_COMPLETED'", [id])).rowCount).toBe(1);
    // The Divisional Head can open every submitted retail request and its report (viewing only).
    const { caseAccess } = await import("@/server/domain/access");
    const dh = await staff("div.head@altbank.ng");
    expect((await caseAccess(db, dh, id)).canView).toBe(true);
    expect((await reviewView(db, id, dh))!.review.verdict).toBe("GO");
  });

  it("Fix: the verdict comes at once, then Periculum finds High risk and the untouched request is returned; a Unit Head exception lets it go on", async () => {
    process.env.PERICULUM_ENABLED = "true";
    resetFixtureVendor();
    setPericulumFetchForTests(fixtureFetch);
    try {
      const id = await vf({ submit: false, skipDocs: ["BANK_STATEMENT"] });
      const rmCtx = await ctxFor(RM);
      const today = lagosDate(new Date());
      await uploadDocument(rmCtx, { applicationId: id, category: "BANK_STATEMENT", filename: "statement.pdf", data: makePdf(STATEMENT(";returnedCheques=2")), meta: { coverageFrom: addDaysToDateString(today, -400), coverageTo: addDaysToDateString(today, -1) } });
      await passRetailCreditChecks(rmCtx, id);
      const submitted = await submitApplication(rmCtx, id, randomUUID());
      // At once: Go so far, with the statement analysis ARAF started still running.
      const r1 = (await latestReview(db, id))!;
      expect(r1).toMatchObject({ run_no: 1, verdict: "GO", periculum: "PENDING" });
      expect(r1.checks.find((c) => c.key === "STATEMENT_RISK")!.outcome).toBe("PENDING");
      expect(JSON.stringify(submitted)).toMatch(/Statement analysis is still running/);
      const analysis = (await db.query("SELECT initiated_by, initiated_role FROM fi_analyses WHERE application_id = $1", [id])).rows[0];
      expect(analysis).toEqual({ initiated_by: null, initiated_role: "ARAF_INTELLIGENCE" });

      // Periculum finishes: High risk (returned cheques); nobody has acted yet, so it goes back to the RM.
      await runWorker();
      const r2 = (await latestReview(db, id))!;
      expect(r2).toMatchObject({ run_no: 2, trigger: "PERICULUM", verdict: "FIX", periculum: "DONE", returned: true });
      expect(r2.items.map((x) => `${x.kind}:${x.key}`)).toContain("FIX:STATEMENT_RISK");
      // With the analysis done, the documents are compared with the calculator (advisory: the verdict comes from the checks).
      const keys = r2.findings.map((x) => x.key);
      expect(keys).toEqual(expect.arrayContaining(["INCOME", "OBLIGATIONS", "STATEMENT_PERIOD"]));
      expect(r2.findings.find((x) => x.key === "INCOME")!.documents).toMatch(/recognised from statements/);
      expect(r2.findings.every((x) => ["OK", "WATCH", "FLAG", "NA"].includes(x.level))).toBe(true);
      expect((await app(id)).stage).toBe("INITIATOR_CORRECTION");
      const corr = (await db.query("SELECT requested_by, reason FROM corrections WHERE application_id = $1 ORDER BY seq DESC LIMIT 1", [id])).rows[0];
      expect(corr.requested_by).toBeNull(); // recorded as ARAF Intelligence, not a staff member
      expect(corr.reason).toMatch(/ARAF Intelligence review: fix/);

      // The RM cannot fix the customer's history: they ask the Unit Head for an exception.
      await expect(requestIntelligenceException(rmCtx, id, "short")).rejects.toThrow(/20 characters/);
      expect((await reviewView(db, id, await staff(RM)))!.canRequestException).toBe(true);
      const exId = await requestIntelligenceException(rmCtx, id, "Both cheques were re-presented and cleared within a week; customer has 4 years of clean history.");
      await expect(requestIntelligenceException(rmCtx, id, "Both cheques were re-presented and cleared within a week; customer has 4 years of clean history.")).rejects.toThrow(/already waiting/);
      await expect(decideIntelligenceException(rmCtx, exId, true, "Approving my own")).rejects.toThrow(/Unit Head/);
      expect((await reviewView(db, id, await staff(UH)))!.canDecideException).toBe(true);
      await decideIntelligenceException(await ctxFor(UH), exId, true, "Cleared cheques seen on the statement; accept.");

      // Resubmitted: the same statements are reused, the risk point is covered by the exception, and it goes on.
      await act(id, "RESUBMIT", {});
      const r3 = (await latestReview(db, id))!;
      expect(r3).toMatchObject({ run_no: 3, trigger: "RESUBMITTED", verdict: "GO", returned: false });
      expect(r3.checks.find((c) => c.key === "STATEMENT_RISK")!.outcome).toBe("EXCEPTED");
      expect((await app(id)).stage).not.toBe("INITIATOR_CORRECTION");
    } finally {
      setPericulumFetchForTests(null);
      delete process.env.PERICULUM_ENABLED;
    }
  });

  it("after a person returns it, a resubmission goes back to that person even when ARAF still finds a point to fix", async () => {
    process.env.PERICULUM_ENABLED = "true";
    resetFixtureVendor();
    setPericulumFetchForTests(fixtureFetch);
    try {
      const id = await vf({ submit: false, skipDocs: ["BANK_STATEMENT"] });
      const rmCtx = await ctxFor(RM);
      const today = lagosDate(new Date());
      await uploadDocument(rmCtx, { applicationId: id, category: "BANK_STATEMENT", filename: "statement.pdf", data: makePdf(STATEMENT(";returnedCheques=2")), meta: { coverageFrom: addDaysToDateString(today, -400), coverageTo: addDaysToDateString(today, -1) } });
      await passRetailCreditChecks(rmCtx, id);
      await submitApplication(rmCtx, id, randomUUID());
      // The Team Lead acts before the statement analysis finishes, so the High risk it finds is flagged, not returned.
      await act(id, "RECOMMEND", { reason: "Analysis verified; certified for credit.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
      await runWorker();
      expect((await latestReview(db, id))!).toMatchObject({ verdict: "FIX", returned: false });
      const uh = await openTaskOf(id);
      expect(uh.stage).toBe("UNIT_HEAD_REVIEW");
      // The Unit Head returns it for something else; the RM corrects and resubmits.
      await act(id, "RETURN", { reason: "Attach the vendor's latest invoice." });
      expect((await openTaskOf(id)).stage).toBe("INITIATOR_CORRECTION");
      const out = await act(id, "RESUBMIT", {});
      const back = await openTaskOf(id);
      expect(back).toMatchObject({ stage: "UNIT_HEAD_REVIEW", assignee_id: uh.assignee_id });
      const r = (await latestReview(db, id))!;
      expect(r).toMatchObject({ trigger: "RESUBMITTED", verdict: "FIX", returned: false });
      expect(JSON.stringify(out)).toMatch(/gone back to the person who returned it/);
      // Never bounced back to the RM by ARAF.
      expect((await db.query("SELECT count(*)::int AS n FROM corrections WHERE application_id = $1 AND requested_by IS NULL", [id])).rows[0].n).toBe(0);
    } finally {
      setPericulumFetchForTests(null);
      delete process.env.PERICULUM_ENABLED;
    }
  });

  it("Justify: a second request for the same customer must be explained before the reviewer can move it on", async () => {
    await vf();
    const id = await vf({ amountKobo: N(8_000_000), proposedMonthlyKobo: N(800_000) });
    const r = (await latestReview(db, id))!;
    expect(r.verdict).toBe("JUSTIFY");
    expect(r.returned).toBe(false);
    expect(r.items).toEqual([expect.objectContaining({ key: "DUPLICATE", kind: "JUSTIFY" })]);
    const t = await openTaskOf(id);
    expect(t.stage).not.toBe("INITIATOR_CORRECTION");
    // The reviewer cannot move it on yet; returning it stays possible.
    await expect(act(id, "RECOMMEND", { reason: "Viable proposal; DSR within threshold.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true })).rejects.toThrow(/Waiting for the RM to justify 1 point/);

    const rmCtx = await ctxFor(RM);
    expect((await reviewView(db, id, await staff(RM)))!.canJustify).toBe(true);
    await expect(submitJustifications(await ctxFor(t.email!), id, { DUPLICATE: "Second asset for the new outlet in Ikeja, separate invoice." })).rejects.toThrow(/Only the RM/);
    await expect(submitJustifications(rmCtx, id, { DUPLICATE: "Second asset" })).rejects.toThrow(/at least 20/);
    expect(await submitJustifications(rmCtx, id, { DUPLICATE: "Second asset for the new outlet in Ikeja, separate invoice." })).toEqual({ left: 0 });
    // The reviewer is told, and the report shows the answer.
    expect((await db.query("SELECT 1 FROM notifications WHERE application_id = $1 AND recipient_id = $2 AND kind = 'INTELLIGENCE_REVIEW'", [id, (await db.query("SELECT id FROM staff WHERE email = $1", [t.email])).rows[0].id])).rowCount).toBe(1);
    expect((await reviewView(db, id, await staff(RM)))!.answers.DUPLICATE.text).toMatch(/Ikeja/);
    await act(id, "RECOMMEND", { reason: "Viable proposal; DSR within threshold.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    expect((await openTaskOf(id)).stage).not.toBe(t.stage);
  });

  it("switched off: no review, and requests flow as before", async () => {
    await db.query("UPDATE feature_switches SET enabled = false WHERE key = 'ARAF_AUTO_REVIEW'");
    const id = await vf();
    expect(await latestReview(db, id)).toBeNull();
    expect((await app(id)).stage).not.toBe("INITIATOR_CORRECTION");
  });
});
