/**
 * Portfolio dashboard: summary maths (pure), drill-down levels, targets, and an end-to-end facility that is
 * approved, waits for disbursement and is then disbursed, seen in the right scopes.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { setCreditBureauForTests } from "@/server/altphones/integrations";
import { TestBureau } from "@/server/demo/altphones-scenario";
import { applyConfig, approveRetailTemplates, createRetailCase, driveBusinessReview, driveCredit, driveToBooking, payAndReconcile, syntheticConfig } from "@/server/demo/retail-scenario";
import { generateClosingDocuments } from "@/server/domain/closing-docs";
import type { FinFact } from "@/server/performance-report";
import { applyFilter, nextLevel, portfolio, portfolioScope, staffTargets, summarise } from "@/server/portfolio";
import { portfolioXlsx } from "@/server/portfolio-xlsx";

const NOW = new Date("2026-12-07T12:00:00Z");
const d = (s: string) => new Date(`${s}T12:00:00Z`);
let n = 0;
function fact(o: Partial<FinFact>): FinFact {
  n++;
  return {
    id: `id${n}`, ref: `REF${n}`, officerId: "o1", segment: "", businessUnit: "", region: "", reportingHead: "", rbe: "", approvedAt: null, disbursedAt: null, declinedAt: null,
    division: "South", unitHead: "UH A", product: "Vendor Financing", category: "Business", officer: "Bola", officerRole: "RM", moLead: "", moHead: "", location: "", status: "", facility: `REF${n}`,
    stage: "SUBMITTED", submittedAt: d("2026-03-01"), requestedKobo: 1_000_00, approved: false, approvedKobo: 0, disbursed: false, disbursedKobo: 0, completed: false, declined: false, pending: true,
    turnaroundHours: null, slaBreaches: 0, invoicePending: false, invoiceCompleted: false, creditException: false, awaitingRmConfirmation: false, missingEvidence: false,
    ...o,
  };
}
const disbursed = (o: Partial<FinFact>, on: string, kobo: number) => fact({ approved: true, approvedAt: d(on), approvedKobo: kobo, disbursed: true, disbursedAt: d(on), disbursedKobo: kobo, stage: "COMPLETED", completed: true, pending: false, ...o });

describe("portfolio summary", () => {
  it("adds up disbursements by month for the current Lagos year, compares months and rolls up to the total", () => {
    const facts = [
      disbursed({ division: "South", unitHead: "UH A", officer: "Bola", officerId: "o1" }, "2026-12-02", 500_000_00),
      disbursed({ division: "South", unitHead: "UH B", officer: "Kemi", officerId: "o2" }, "2026-11-10", 300_000_00),
      disbursed({ division: "North", unitHead: "UH C", officer: "Sani", officerId: "o3" }, "2026-12-05", 200_000_00),
      disbursed({ division: "North", unitHead: "UH C", officer: "Sani", officerId: "o3" }, "2025-12-05", 999_000_00), // last year: excluded
      fact({ division: "North", unitHead: "UH C", officer: "Sani", officerId: "o3", approved: true, approvedAt: d("2026-12-06"), approvedKobo: 80_000_00, stage: "DISBURSEMENT_CHECK" }),
      fact({ division: "South", unitHead: "UH A", officer: "Bola", stage: "INITIATOR_CORRECTION", requestedKobo: 40_000_00 }),
    ];
    const p = summarise(facts, {}, NOW, new Map());
    expect(p.year).toBe(2026);
    expect(p.months).toHaveLength(12);
    expect(p.ytdKobo).toBe(1_000_000_00);
    expect(p.monthKobo).toBe(700_000_00);
    expect(p.prevMonthKobo).toBe(300_000_00);
    expect(p.awaiting).toEqual({ count: 1, kobo: 80_000_00 });
    expect(p.rework).toEqual({ count: 1, kobo: 40_000_00 });
    expect(p.targetYearKobo).toBeNull(); // no approved target: none is invented
    // First level with more than one entry is the division; the groups add up to the total.
    expect(p.level).toBe("division");
    expect(p.groups.map((g) => g.name)).toEqual(["South", "North"]);
    expect(p.groups.reduce((a, g) => a + g.ytdKobo, 0)).toBe(p.ytdKobo);
    expect(p.topProduct?.name).toBe("Vendor Financing");
    expect(p.bestMonth?.index).toBe(11);
  });

  it("skips a level with a single entry and narrows by the drill-down filter", () => {
    const facts = [disbursed({ division: "South", unitHead: "UH A", officer: "Bola" }, "2026-12-01", 1), disbursed({ division: "South", unitHead: "UH A", officer: "Ade" }, "2026-12-01", 1)];
    expect(nextLevel(facts, {})).toBe("officer");
    const p = summarise([...facts, disbursed({ division: "North", unitHead: "UH C", officer: "Sani" }, "2026-12-01", 1)], { division: "South" }, NOW, new Map());
    expect(p.facts).toHaveLength(2);
    expect(p.level).toBe("officer");
    expect(applyFilter(facts, { officer: "Bola" })).toHaveLength(1);
    expect(nextLevel(applyFilter(facts, { officer: "Bola" }), { division: "South", unitHead: "UH A", officer: "Bola" })).toBeNull();
  });

  it("uses approved staff targets for the officers in view, by year and month", () => {
    const facts = [disbursed({ officerId: "o1" }, "2026-12-01", 600_00), disbursed({ officerId: "o2", officer: "Kemi" }, "2026-12-01", 400_00)];
    const t = new Map([["o1", Array(12).fill(100_00)], ["o9", Array(12).fill(5_000_00)]]);
    const p = summarise(facts, {}, NOW, t);
    expect(p.targetYearKobo).toBe(1_200_00); // only o1 is in view
    expect(p.targetMonthKobo).toBe(100_00);
  });
});

describe("portfolio end to end", () => {
  beforeEach(async () => {
    await resetDb();
    setCreditBureauForTests(new TestBureau(700));
    await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
  });
  afterEach(() => setCreditBureauForTests(undefined));

  const sid = async (email: string) => (await db.query<{ id: string }>("SELECT id FROM staff WHERE email = $1", [email])).rows[0].id;

  it("shows an approved facility as awaiting, then as disbursed this year, to the bank and to its RM only", async () => {
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: 10_000_000_00, tenorMonths: 12, incomeBasisKobo: 10_000_000_00, proposedMonthlyKobo: 1_000_000_00 });
    await approveRetailTemplates();
    await driveBusinessReview(id);
    await driveCredit(id);
    await generateClosingDocuments(id);
    const now = new Date();
    const bank = await portfolioScope(db, await sid("superadmin@altbank.ng"));
    expect(bank.kind).toBe("ALL");
    let p = await portfolio(db, bank, {}, now);
    expect(p.facts.map((f) => f.id)).toContain(id);
    expect(p.awaiting.count).toBeGreaterThanOrEqual(1);
    const before = p.ytdKobo;

    await driveToBooking(id);
    await payAndReconcile(id);
    const rec = (await db.query<{ amount_kobo: string }>("SELECT amount_kobo::text FROM disbursements WHERE application_id = $1", [id])).rows[0];
    expect(rec).toBeTruthy();
    p = await portfolio(db, bank, {}, now);
    expect(p.ytdKobo - before).toBe(Number(rec.amount_kobo));
    expect(p.disbursedByMonth.reduce((a, b) => a + b, 0)).toBe(p.ytdKobo);

    // The RM (no management report role) sees their own book; another RM does not see it.
    const rmScope = await portfolioScope(db, await sid("rm.bola@altbank.ng"));
    expect(rmScope.kind).toBe("STAFF");
    expect((await portfolio(db, rmScope, {}, now)).facts.map((f) => f.id)).toContain(id);
    const other = (await db.query<{ id: string }>("SELECT s.id FROM staff s JOIN role_assignments ra ON ra.staff_id = s.id AND ra.active AND ra.role = 'RM' WHERE s.email <> 'rm.bola@altbank.ng' AND NOT EXISTS (SELECT 1 FROM role_assignments x WHERE x.staff_id = s.id AND x.active AND x.role <> 'RM') LIMIT 1")).rows[0];
    if (other) expect((await portfolio(db, await portfolioScope(db, other.id), {}, now)).facts.map((f) => f.id)).not.toContain(id);

    // Excel: summary, month by month, roll-up with a grand total equal to the dashboard, facilities.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await portfolioXlsx(p, now, "Bank-wide")) as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By month", "Roll-up", "Facilities"]);
    const ru = wb.getWorksheet("Roll-up")!;
    const grand = ru.getRow(ru.rowCount);
    expect(grand.getCell(1).value).toBe("Grand total");
    expect(Math.round(Number(grand.getCell(6).value) * 100)).toBe(p.ytdKobo);
  });

  it("reads only approved monthly disbursed-value targets for staff", async () => {
    const rm = await sid("rm.bola@altbank.ng");
    const by = await sid("superadmin@altbank.ng");
    const ap = await sid("unit.head@altbank.ng");
    await db.query(
      `INSERT INTO performance_targets (scope_type, staff_id, metric, period_month, target_value, status, reason, proposed_by, proposed_at, decided_by, decided_at)
       VALUES ('STAFF', $1, 'DISBURSED_VALUE', '2026-12-01', 5000000, 'APPROVED', 'Year plan', $2, now(), $3, now()),
              ('STAFF', $1, 'DISBURSED_VALUE', '2026-11-01', 7000000, 'PROPOSED', 'Year plan', $2, now(), NULL, NULL)`,
      [rm, by, ap],
    );
    const t = await staffTargets(db, 2026, [rm]);
    expect(t.get(rm)![11]).toBe(5000000);
    expect(t.get(rm)![10]).toBe(0);
  });
});
