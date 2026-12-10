/**
 * Disbursement team's document list: the call memo / evidence of visit is mandatory at origination for every
 * product; the RM's monitoring pledge, the Altmall line-of-business confirmation and the customer's repayment
 * undertaking are tick-boxes in the closing pack, counted before the pack can go forward and before disbursement.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { act, ctxFor, makePdf, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, driveBusinessReview, driveCredit, syntheticConfig } from "@/server/demo/retail-scenario";
import { generateOffer } from "@/server/domain/offer";
import { uploadDocument } from "@/server/domain/documents";
import { CONFIRMATION_CODES, VENDOR_FINANCING_CHECKLIST, checklistStatus, isConfirmation, missingRequired, setClosingConfirmation } from "@/server/domain/closing-checklist";
import { effectiveConfig } from "@/server/domain/products";
import { outstandingDocsReport } from "@/server/domain/outstanding-docs";

beforeEach(resetDb);

const N = (n: number) => n * 100;
const RM = "rm.bola@altbank.ng";
const newCase = (skipDocs?: string[]) =>
  createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000), skipDocs });

describe("call memo at origination", () => {
  it("every product and customer type requires it, whatever the saved configuration says", async () => {
    for (const p of ["VENDOR_FINANCING", "ALT_POWER", "ALT_DRIVE"]) {
      await applyConfig(p, syntheticConfig(p as never));
      const cfg = (await effectiveConfig(db, p, new Date()))!.config;
      for (const prof of Object.values(cfg.profiles)) {
        if (!prof) continue;
        expect(prof.documents.find((d) => d.code === "CALL_MEMO")).toMatchObject({ requirement: "MANDATORY", stage: "SUBMISSION" });
      }
    }
  });

  it("a request without it cannot be submitted", async () => {
    await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
    const err = await newCase(["CALL_MEMO"]).then(() => null, (e) => e);
    expect(err).toBeTruthy();
    expect(JSON.stringify(err.fields ?? err.details ?? {})).toMatch(/call memo or evidence of your visit/i);
  });
});

describe("closing-pack confirmations", () => {
  async function atOffer() {
    await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
    const id = await newCase();
    await driveBusinessReview(id);
    await driveCredit(id);
    return id;
  }

  it("are outstanding until the initiator ticks them; the pack cannot go forward without them", async () => {
    const id = await atOffer();
    const app = (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];
    const missing = await missingRequired(db, app);
    expect(missing).toEqual(expect.arrayContaining(["RM pledge to monitor facility performance", "Customer's line of business confirmed on Altmall", "Customer's undertaking to ensure timely repayment"]));

    const t = await openTaskOf(id);
    const ctx = await ctxFor(t.email!);
    await generateOffer(ctx, id);
    const requiredDocs = VENDOR_FINANCING_CHECKLIST.filter((i) => i.required && !isConfirmation(i.code) && i.code !== "GENERATED_OFFER").map((i) => i.code);
    for (const c of [...requiredDocs, "REMITA_MANDATE"]) {
      await uploadDocument(ctx, { applicationId: id, category: c, filename: `${c}.pdf`, data: makePdf(c) });
    }
    await expect(act(id, "SUBMIT_PACK", { contractStepsConfirmed: true })).rejects.toThrow(/RM pledge to monitor/);
    const report = await outstandingDocsReport(db, { all: true, regions: null }, new Date());
    expect(report.rows.find((r) => r.id === id)!.outstanding).toContain("Customer's undertaking to ensure timely repayment");

    // Only the initiator can tick.
    await expect(setClosingConfirmation(await ctxFor("superadmin@altbank.ng"), id, "RM_MONITORING_PLEDGE", true)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const rm = await ctxFor(RM);
    // Insurance cannot be confirmed without evidence of payment.
    await expect(setClosingConfirmation(rm, id, "INSURANCE_TRANSACTIONS", true)).rejects.toThrow(/evidence of the Takaful insurance payment/);
    await uploadDocument(rm, { applicationId: id, category: "INSURANCE_PAYMENT_EVIDENCE", filename: "takaful.pdf", data: makePdf("paid") });
    for (const code of CONFIRMATION_CODES) await setClosingConfirmation(rm, id, code, true);
    const st = await checklistStatus(db, app);
    const pledge = st.find((s) => s.code === "RM_MONITORING_PLEDGE")!;
    expect(pledge.onFile).toBe(true);
    expect(pledge.confirmation?.by).toBeTruthy();
    expect((await db.query("SELECT count(*)::int AS n FROM audit_events WHERE application_id = $1 AND action = 'CLOSING_CONFIRMATION_GIVEN'", [id])).rows[0].n).toBe(4);

    // Withdrawn → outstanding again; ticked → the pack goes forward.
    await setClosingConfirmation(rm, id, "REPAYMENT_UNDERTAKING", false);
    expect(await missingRequired(db, app)).toContain("Customer's undertaking to ensure timely repayment");
    await setClosingConfirmation(rm, id, "REPAYMENT_UNDERTAKING", true);
    await act(id, "SUBMIT_PACK", { contractStepsConfirmed: true });
    expect((await db.query("SELECT stage FROM applications WHERE id = $1", [id])).rows[0].stage).not.toBe("OFFER_PREPARATION");
    // Locked once the pack has moved on.
    await expect(setClosingConfirmation(rm, id, "REPAYMENT_UNDERTAKING", false)).rejects.toThrow(/offer pack is being prepared/);
  });
});

describe("Takaful insurance instruction", () => {
  it("splits 1% of the approved amount into 0.5% to the partner and the balance to the remainder account, and prompts the initiator", async () => {
    const { insuranceSplit, insuranceInstruction } = await import("@/server/domain/insurance");
    expect(insuranceSplit(N(10_000_000), { total_bp: 100, partner_bp: 50 })).toEqual({ totalKobo: N(100_000), partnerKobo: N(50_000), remainderKobo: N(50_000) });
    const odd = insuranceSplit(333_333, { total_bp: 100, partner_bp: 50 });
    expect(odd.partnerKobo + odd.remainderKobo).toBe(odd.totalKobo);

    await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
    const id = await newCase();
    await driveBusinessReview(id);
    await driveCredit(id);
    const ins = (await insuranceInstruction(db, id))!;
    expect(ins.split.totalKobo).toBe(Math.round(ins.approvedKobo / 100));
    expect(ins.text).toMatch(/001NGN2202770007/);
    expect(ins.text).toMatch(/NOOR TAKAFUL INSURANCE LIMITED/);
    expect(ins.text).toMatch(/0514455401 \(Mandatory\)/);
    expect(ins.narration).toMatch(/^Takaful ifo /);
    const n = (await db.query("SELECT 1 FROM notifications WHERE kind = 'INSURANCE_TO_CONFIRM' AND application_id = $1", [id])).rowCount;
    const m = (await db.query("SELECT to_addresses FROM notification_outbox WHERE kind = 'INSURANCE_TO_CONFIRM' AND application_id = $1", [id])).rows;
    expect(n).toBe(1);
    expect(m[0].to_addresses).toEqual([RM]);
  });
});

describe("Insurance settings (Super Admin)", () => {
  it("validates, saves with a reason, audits the previous values and changes the instruction", async () => {
    const { saveInsuranceSettings, insuranceSettings } = await import("@/server/domain/insurance");
    const admin = await ctxFor("superadmin@altbank.ng");
    const base = { enabled: true, totalPercent: "1", partnerPercent: "0.5", collectionsAccountNo: "001NGN2202770007", collectionsAccountName: "Wakeel Insurance Collections Account", partnerAccountName: "NOOR TAKAFUL INSURANCE LIMITED", partnerBank: "The Alternative Bank", partnerAccountNo: "0500642095", remainderAccountNo: "0514455401", narrationPrefix: "Takaful ifo", reason: "Partner share revised by the insurance desk." };
    await expect(saveInsuranceSettings(admin, { ...base, partnerPercent: "2" })).rejects.toMatchObject({ fields: { partnerPercent: expect.stringMatching(/cannot be more/) } });
    await expect(saveInsuranceSettings(admin, { ...base, reason: "short" })).rejects.toMatchObject({ fields: { reason: expect.any(String) } });
    await expect(saveInsuranceSettings(await ctxFor(RM), base)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await saveInsuranceSettings(admin, { ...base, partnerPercent: "0.6" });
    expect((await insuranceSettings(db))!.partner_bp).toBe(60);
    const ev = (await db.query("SELECT details FROM audit_events WHERE action = 'INSURANCE_SETTINGS_CHANGED'")).rows[0];
    expect(ev.details.previous.partner_bp).toBe(50);
    expect(ev.details.next.partner_bp).toBe(60);
  });
});
