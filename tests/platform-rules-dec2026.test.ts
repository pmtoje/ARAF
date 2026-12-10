/**
 * Bank decisions of December 2026:
 *  - no transaction above ₦50,000,000 is processed on ARAF;
 *  - the disbursement cutoff is 3:00 pm Lagos time (bank process flow; configurable by the Super Admin);
 *  - evidence that the CRMS code was logged is required before disbursement, for every product;
 *  - Staff Salary Advance is removed for everyone.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { act, createSubmittedCase, ctxFor, driveToOffer, makePdf, openTaskOf, preparePack } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, syntheticConfig } from "@/server/demo/retail-scenario";
import { uploadDocument } from "@/server/domain/documents";
import { retailReadiness } from "@/server/domain/retail";
import { platformCapErrors, productConfigSchema } from "@/server/domain/products";
import { PLATFORM_MAX_KOBO, overPlatformMax } from "@/lib/limits";
import { cutoffLabel, cutoffTime, processingDay, setCutoffTime } from "@/server/domain/cutoff";
import { fromLagos } from "@/server/time";

beforeEach(resetDb);

describe("no transaction above ₦50,000,000", () => {
  it("the limit is ₦50m exactly", () => {
    expect(overPlatformMax(PLATFORM_MAX_KOBO)).toBe(false);
    expect(overPlatformMax(PLATFORM_MAX_KOBO + 1)).toBe(true);
  });

  it("a product's maximum cannot be proposed or published above ₦50m, but older versions above it still load", () => {
    const cfg = syntheticConfig("VENDOR_FINANCING");
    const [key, rules] = Object.entries(cfg.profiles).find(([, r]) => r)!;
    const at = { ...cfg, profiles: { ...cfg.profiles, [key]: { ...rules!, maxAmountKobo: PLATFORM_MAX_KOBO } } };
    const above = { ...cfg, profiles: { ...cfg.profiles, [key]: { ...rules!, maxAmountKobo: PLATFORM_MAX_KOBO + 100 } } };
    expect(platformCapErrors(at)).toEqual({});
    expect(Object.values(platformCapErrors(above))[0]).toMatch(/does not process transactions above/);
    // Reading a stored version set before the cap must not fail (the request page depends on it).
    expect(productConfigSchema.safeParse(above).success).toBe(true);
  });

  it("a retail request above ₦50m cannot be submitted, whatever the approval policy", async () => {
    await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING", (c) => (c.approvalPolicy = "RETAIL_CX_V1")));
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: PLATFORM_MAX_KOBO + 100_00, tenorMonths: 12, incomeBasisKobo: 500_000_000_00, proposedMonthlyKobo: 1_000_000_00, submit: false });
    const r = await retailReadiness(db, id, new Date());
    expect(JSON.stringify(r)).toMatch(/does not process transactions above/);
  });
});

describe("disbursement cutoff: 3:00 pm Lagos", () => {
  it("defaults to 3:00 pm; ready after the cutoff or at a weekend means the next business day", async () => {
    expect(await cutoffTime(db)).toBe("15:00");
    expect(cutoffLabel("16:00")).toBe("4:00 pm");
    // Wednesday 2 Dec 2026.
    expect(processingDay(fromLagos(2026, 12, 2, 15, 59), "16:00")).toEqual({ date: "2026-12-02", afterCutoff: false });
    expect(processingDay(fromLagos(2026, 12, 2, 16, 0), "16:00")).toEqual({ date: "2026-12-03", afterCutoff: true });
    // Friday after the cutoff, and Saturday: Monday 7 Dec.
    expect(processingDay(fromLagos(2026, 12, 4, 16, 30), "16:00")).toEqual({ date: "2026-12-07", afterCutoff: true });
    expect(processingDay(fromLagos(2026, 12, 5, 10, 0), "16:00")).toEqual({ date: "2026-12-07", afterCutoff: true });
  });

  it("only a Super Admin can change it, with a reason; the change is audited", async () => {
    await expect(setCutoffTime(await ctxFor("do1@altbank.ng"), "15:00", "Operations memo")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(setCutoffTime(await ctxFor("superadmin@altbank.ng"), "25:00", "Operations memo")).rejects.toMatchObject({ code: "VALIDATION" });
    await setCutoffTime(await ctxFor("superadmin@altbank.ng"), "16:00", "Operations memo OPS/2026/12");
    expect(await cutoffTime(db)).toBe("16:00");
    const a = (await db.query("SELECT details FROM audit_events WHERE action = 'DISBURSEMENT_CUTOFF_CHANGED'")).rows;
    expect(a[0].details).toEqual({ before: "15:00", after: "16:00" });
  });
});

describe("CRMS: evidence that the code was logged", () => {
  it("WakeelBoost: Disbursement Officer 1 cannot pass the check without the CRMS evidence", async () => {
    const id = await createSubmittedCase({ initiator: "RM", amountKobo: 100_000_000 });
    await driveToOffer(id);
    await preparePack(id);
    await act(id, "SUBMIT_PACK");
    const t = await openTaskOf(id);
    await uploadDocument(await ctxFor(t.email!), { applicationId: id, category: "INSURANCE_EVIDENCE", filename: "insurance-evidence.pdf", data: makePdf("Insurance evidence") });
    await act(id, "FORWARD");
    expect((await openTaskOf(id)).stage).toBe("DISBURSEMENT_CHECK");
    await expect(act(id, "OKAY", { crmsLogged: true, withEvidence: false })).rejects.toThrow(/CRMS code was logged/);
    const do1 = (await openTaskOf(id)).email!;
    await uploadDocument(await ctxFor(do1), { applicationId: id, category: "CRMS_EVIDENCE", filename: "crms.pdf", data: makePdf("CRMS logged") });
    await act(id, "OKAY", { crmsLogged: true });
    expect((await openTaskOf(id)).stage).toBe("DISBURSEMENT_BOOKING");
  });
});

describe("Staff Salary Advance is removed for everyone", () => {
  it("every address of the product leads away and nobody can be given its roles", () => {
    const mw = readFileSync("src/middleware.ts", "utf8");
    for (const p of ["/staff-request", "/staff-financing", "/admin/staff-financing", "/admin/salary-register", "/enter/staff-personal-request"]) expect(mw).toContain(`"${p}"`);
    const staffAdmin = readFileSync("src/app/(app)/admin/staff/page.tsx", "utf8");
    expect(staffAdmin).toMatch(/r !== "STAFF_APPLICANT" && r !== "SALARY_REGISTER_ADMIN"/);
    expect(readFileSync("src/app/(app)/layout.tsx", "utf8")).toMatch(/const staffOk = false;/);
  });
});
