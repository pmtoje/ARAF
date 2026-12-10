/**
 * Insurance funding prompt (Dec 2026): before a retail request is submitted the RM is shown the Takaful insurance
 * amount and confirms the customer was told to fund their AltBank account. The amount is recomputed on the server
 * from the saved request and the Super Admin settings, and the confirmation is recorded on the audit trail.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { setCreditBureauForTests } from "@/server/altphones/integrations";
import { TestBureau } from "@/server/demo/altphones-scenario";
import { ctxFor } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, syntheticConfig } from "@/server/demo/retail-scenario";
import { insuranceFundingQuote, recordInsuranceFundingAdvice } from "@/server/domain/insurance";
import { auditLabel } from "@/lib/audit-events";

const N = (n: number) => n * 100;

beforeEach(async () => {
  await resetDb();
  setCreditBureauForTests(new TestBureau(700));
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
});
afterEach(() => setCreditBureauForTests(undefined));

describe("insurance funding prompt", () => {
  it("quotes the rate on the saved amount and records the RM's confirmation on the audit trail", async () => {
    await db.query("UPDATE insurance_settings SET enabled = true, total_bp = 100 WHERE id = 1");
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    const q = await insuranceFundingQuote(db, id);
    expect(q).toEqual({ requestedKobo: N(10_000_000), totalBp: 100, insuranceKobo: N(100_000) });
    await recordInsuranceFundingAdvice(await ctxFor("rm.bola@altbank.ng"), id, q!);
    const e = (await db.query("SELECT a.action, a.reason, a.details, s.email FROM audit_events a JOIN staff s ON s.id = a.actor_id WHERE a.application_id = $1 AND a.action = 'INSURANCE_FUNDING_ADVISED'", [id])).rows;
    expect(e).toHaveLength(1);
    expect(e[0].email).toBe("rm.bola@altbank.ng");
    expect(e[0].reason).toMatch(/₦100,000\.00 \(1% of ₦10,000,000\.00 requested\)/);
    expect(e[0].details).toMatchObject({ insuranceKobo: N(100_000), requestedKobo: N(10_000_000), rateBp: 100 });
    expect(auditLabel("INSURANCE_FUNDING_ADVISED").label).toMatch(/fund their AltBank account/);
    // The Super Admin rate is used, not a fixed 1%.
    await db.query("UPDATE insurance_settings SET total_bp = 150 WHERE id = 1");
    expect((await insuranceFundingQuote(db, id))?.insuranceKobo).toBe(N(150_000));
  });

  it("asks for nothing when the insurance instruction is switched off", async () => {
    await db.query("UPDATE insurance_settings SET enabled = false WHERE id = 1");
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    expect(await insuranceFundingQuote(db, id)).toBeNull();
  });
});
