/** Excel download of the portfolio dashboard: summary, month by month, the roll-up with subtotals, and the facilities. */
import ExcelJS from "exceljs";
import { formatLagos, lagosParts } from "./time";
import { MONTHS, type Portfolio } from "./portfolio";

const naira = (kobo: number) => Math.round(kobo) / 100;
const NUM = "#,##0.00";

export async function portfolioXlsx(p: Portfolio, now: Date, scopeLabel: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "AltBank Retail Asset Factory";
  wb.created = now;
  const head = (ws: ExcelJS.Worksheet, cols: [string, number][]) => {
    ws.columns = cols.map(([header, width]) => ({ header, width }));
    const h = ws.getRow(1);
    h.font = { bold: true, color: { argb: "FF111111" } };
    h.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFD23F" } };
    h.alignment = { vertical: "middle", wrapText: true };
    h.height = 22;
    ws.views = [{ state: "frozen", ySplit: 1 }];
  };
  const total = (row: ExcelJS.Row, dark = false) => {
    row.font = { bold: true, color: { argb: dark ? "FFFFFFFF" : "FF111111" } };
    row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: dark ? "FF1C1D20" : "FFF2F2F2" } };
  };

  const s = wb.addWorksheet("Summary");
  s.columns = [{ width: 40 }, { width: 22 }];
  s.addRow(["Retail finance portfolio"]).font = { bold: true, size: 14 };
  s.addRow(["Generated", formatLagos(now)]);
  s.addRow(["Scope", scopeLabel]);
  s.addRow(["Year", p.year]);
  s.addRow([]);
  const pct = (v: number | null) => (v === null ? "No target" : `${v.toFixed(1)}%`);
  for (const [k, v] of [
    ["Disbursed, year to date (NGN)", naira(p.ytdKobo)],
    [`Disbursed in ${MONTHS[p.monthIndex]} (NGN)`, naira(p.monthKobo)],
    ["Approved, year to date (NGN)", naira(p.approvedYtdKobo)],
    ["Year target (NGN)", p.targetYearKobo === null ? "No approved target" : naira(p.targetYearKobo)],
    ["Achieved against year target", pct(p.targetYearKobo ? (p.ytdKobo / p.targetYearKobo) * 100 : null)],
    ["Requests submitted, year to date", p.submittedYtd],
    ["Facilities disbursed, year to date", p.disbursedYtd],
    ["Conversion (disbursed ÷ submitted)", p.conversionPct === null ? "—" : `${p.conversionPct.toFixed(1)}%`],
    ["Approved, awaiting disbursement (NGN)", naira(p.awaiting.kobo)],
    ["Facilities awaiting disbursement", p.awaiting.count],
    ["Facilities in rework", p.rework.count],
  ] as [string, string | number][]) {
    const r = s.addRow([k, v]);
    if (typeof v === "number" && k.includes("NGN")) r.getCell(2).numFmt = NUM;
  }

  const m = wb.addWorksheet("By month");
  head(m, [["Month", 12], ["Approved (NGN)", 20], ["Disbursed (NGN)", 20]]);
  p.months.forEach((mo, i) => {
    const r = m.addRow([mo, naira(p.approvedByMonth[i]), naira(p.disbursedByMonth[i])]);
    r.getCell(2).numFmt = r.getCell(3).numFmt = NUM;
  });
  const mt = m.addRow(["Total", naira(p.approvedYtdKobo), naira(p.ytdKobo)]);
  mt.getCell(2).numFmt = mt.getCell(3).numFmt = NUM;
  total(mt, true);

  // Roll-up: Division → Unit → Officer, each with a subtotal, adding up to the grand total.
  const ru = wb.addWorksheet("Roll-up");
  head(ru, [["Division", 26], ["Unit Head", 26], ["Officer", 26], ["Facilities", 11], ["Approved YTD (NGN)", 20], ["Disbursed YTD (NGN)", 20]]);
  const yearOf = (d: Date | null) => (d ? lagosParts(d).year : 0);
  const disb = (fs: Portfolio["facts"]) => fs.filter((f) => f.disbursed && f.disbursedAt && yearOf(f.disbursedAt) === p.year).reduce((a, f) => a + f.disbursedKobo, 0);
  const appr = (fs: Portfolio["facts"]) => fs.filter((f) => f.approved && f.approvedAt && yearOf(f.approvedAt) === p.year).reduce((a, f) => a + f.approvedKobo, 0);
  const groupBy = <T,>(xs: T[], k: (x: T) => string) => {
    const g = new Map<string, T[]>();
    for (const x of xs) g.set(k(x), [...(g.get(k(x)) ?? []), x]);
    return [...g].sort((a, b) => a[0].localeCompare(b[0]));
  };
  const line = (cells: (string | number)[], kind: "row" | "sub" | "grand") => {
    const r = ru.addRow(cells);
    r.getCell(5).numFmt = r.getCell(6).numFmt = NUM;
    if (kind !== "row") total(r, kind === "grand");
  };
  for (const [div, dfs] of groupBy(p.facts, (f) => f.division)) {
    for (const [uh, ufs] of groupBy(dfs, (f) => f.unitHead)) {
      for (const [off, ofs] of groupBy(ufs, (f) => f.officer)) line([div, uh, off, ofs.length, naira(appr(ofs)), naira(disb(ofs))], "row");
      line([div, `${uh} total`, "", ufs.length, naira(appr(ufs)), naira(disb(ufs))], "sub");
    }
    line([`${div} total`, "", "", dfs.length, naira(appr(dfs)), naira(disb(dfs))], "sub");
  }
  line(["Grand total", "", "", p.facts.length, naira(appr(p.facts)), naira(disb(p.facts))], "grand");

  const fc = wb.addWorksheet("Facilities");
  head(fc, [["Reference", 20], ["Product", 22], ["Officer", 24], ["Unit Head", 24], ["Division", 24], ["Status", 26], ["Approved (NGN)", 18], ["Disbursed (NGN)", 18], ["Disbursed on", 14]]);
  for (const f of p.facts) {
    const r = fc.addRow([f.ref, f.product, f.officer, f.unitHead, f.division, f.status, naira(f.approvedKobo), naira(f.disbursedKobo), f.disbursedAt ? f.disbursedAt.toISOString().slice(0, 10) : ""]);
    r.getCell(7).numFmt = r.getCell(8).numFmt = NUM;
  }
  fc.autoFilter = { from: "A1", to: "I1" };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
