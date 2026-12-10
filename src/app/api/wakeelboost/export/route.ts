import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { wakeelboostAccess, wbCases, wbDocuments, wbReport } from "@/server/wakeelboost/views";
import { auditOutsideTx } from "@/server/audit";
import { CATEGORY_LABEL } from "@/server/domain/documents";
import { toCsv } from "@/lib/csv";
import { koboToNairaString } from "@/server/money";
import { formatLagos, lagosDate } from "@/server/time";

const naira = (kobo: string | number | null | undefined) => Number(koboToNairaString(Number(kobo ?? 0)));
const num = (kobo: string | number | null | undefined) => naira(kobo);

function head(ws: ExcelJS.Worksheet, cols: [string, number][]) {
  ws.columns = cols.map(([header, width]) => ({ header, width }));
  const h = ws.getRow(1);
  h.font = { bold: true, color: { argb: "FF111111" } };
  h.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFD23F" } };
  h.alignment = { vertical: "middle", wrapText: true };
  h.height = 22;
  ws.views = [{ state: "frozen", ySplit: 1 }];
}

function csvBlock(headers: string[], rows: (string | number | null | undefined)[][]): string {
  return toCsv(headers, rows).replace(/^\uFEFF/, "");
}

export async function GET(req: Request) {
  const { session, ctx } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) return new NextResponse("Forbidden", { status: 403 });
  const url = new URL(req.url);
  const sp = Object.fromEntries(url.searchParams.entries());
  const dataset = sp.dataset === "documents" || sp.dataset === "report" ? sp.dataset : "cases";
  const format = sp.format === "xlsx" ? "xlsx" : "csv";
  const name = `wakeelboost-${dataset}-${lagosDate(ctx.now)}`;
  const common = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

  if (dataset === "cases") {
    const list = await wbCases(db, session.staffId, access, {
      q: sp.q,
      group: sp.group,
      stage: sp.stage,
      status: sp.status,
      initiator: sp.initiator,
      assignee: sp.assignee,
      sort: sp.sort,
      dir: sp.dir,
      pageSize: 5000,
    });
    const rows = list.rows;
    await auditOutsideTx(ctx, { action: "REPORT_EXPORT", details: { report: "WAKEELBOOST_CASES", format, rows: rows.length } });
    if (format === "xlsx") {
      const wb = new ExcelJS.Workbook();
      wb.creator = "AltBank ARAF";
      wb.created = ctx.now;
      const ws = wb.addWorksheet("WakeelBoost cases");
      head(ws, [
        ["Reference", 20],
        ["Customer", 28],
        ["Initiator", 24],
        ["Amount (NGN)", 16],
        ["Stage", 26],
        ["Status", 14],
        ["Current owner", 24],
        ["Documents", 11],
        ["Submitted", 18],
        ["Updated", 18],
        ["Region", 14],
        ["Request", 40],
      ]);
      for (const r of rows) {
        const row = ws.addRow([
          r.ref,
          r.customer_name ?? "",
          r.initiator_name,
          num(r.amount_kobo),
          r.stage,
          r.status,
          r.owner_name ?? "",
          r.document_count,
          r.submitted_at ? formatLagos(r.submitted_at) : "",
          formatLagos(r.updated_at),
          r.region ?? "",
          `/requests/${r.id}`,
        ]);
        row.getCell(4).numFmt = "#,##0.00";
      }
      ws.autoFilter = { from: "A1", to: "L1" };
      const body = Buffer.from(await wb.xlsx.writeBuffer());
      return new NextResponse(new Uint8Array(body), {
        headers: { ...common, "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${name}.xlsx"` },
      });
    }
    const body = toCsv(
      ["Reference", "Customer", "Initiator", "Amount (NGN)", "Stage", "Status", "Current owner", "Documents", "Submitted", "Updated", "Region", "Request"],
      rows.map((r) => [
        r.ref,
        r.customer_name ?? "",
        r.initiator_name,
        koboToNairaString(Number(r.amount_kobo ?? 0)),
        r.stage,
        r.status,
        r.owner_name ?? "",
        r.document_count,
        r.submitted_at ? formatLagos(r.submitted_at) : "",
        formatLagos(r.updated_at),
        r.region ?? "",
        `/requests/${r.id}`,
      ]),
    );
    return new NextResponse(body, { headers: { ...common, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}.csv"` } });
  }

  if (dataset === "documents") {
    const r = await wbDocuments(db, session.staffId, access, { q: sp.q, only: sp.only });
    await auditOutsideTx(ctx, { action: "REPORT_EXPORT", details: { report: "WAKEELBOOST_DOCUMENTS", format, rows: r.rows.length } });
    if (format === "xlsx") {
      const wb = new ExcelJS.Workbook();
      wb.creator = "AltBank ARAF";
      wb.created = ctx.now;
      const ws = wb.addWorksheet("Documents");
      head(ws, [
        ["Reference", 20],
        ["Customer", 28],
        ["Initiator", 24],
        ["Stage", 26],
        ["Documents", 11],
        ["Last upload", 18],
        ["Outstanding", 60],
        ["Request", 40],
      ]);
      for (const x of r.rows) {
        const row = ws.addRow([x.ref, x.customer_name ?? "", x.initiator_name, x.stage_label, x.document_count, x.last_document_at ? formatLagos(x.last_document_at) : "", x.outstanding.join("\n"), `/requests/${x.id}?tab=documents`]);
        row.alignment = { vertical: "top", wrapText: true };
      }
      ws.autoFilter = { from: "A1", to: "H1" };
      const types = wb.addWorksheet("Document types");
      head(types, [
        ["Document type", 44],
        ["Files", 10],
      ]);
      for (const c of r.categories) types.addRow([CATEGORY_LABEL[c.category] ?? c.category.replace(/_/g, " "), c.count]);
      const body = Buffer.from(await wb.xlsx.writeBuffer());
      return new NextResponse(new Uint8Array(body), {
        headers: { ...common, "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${name}.xlsx"` },
      });
    }
    const body = toCsv(
      ["Reference", "Customer", "Initiator", "Stage", "Documents", "Last upload", "Outstanding", "Request"],
      r.rows.map((x) => [x.ref, x.customer_name ?? "", x.initiator_name, x.stage_label, x.document_count, x.last_document_at ? formatLagos(x.last_document_at) : "", x.outstanding.join("; "), `/requests/${x.id}?tab=documents`]),
    );
    return new NextResponse(body, { headers: { ...common, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}.csv"` } });
  }

  const days = Number(sp.days ?? 30);
  const r = await wbReport(db, session.staffId, access, { sinceDays: Number.isFinite(days) ? days : 30, now: ctx.now });
  await auditOutsideTx(ctx, { action: "REPORT_EXPORT", details: { report: "WAKEELBOOST_REPORT", format, days: r.sinceDays } });
  const period = r.sinceDays === 0 ? "All time" : `Last ${r.sinceDays} days`;
  const scope = access.oversight ? (access.regions?.length ? `States: ${access.regions.join(", ")}` : "Bank-wide") : "Cases initiated, supervised or assigned to the exporting user";

  if (format === "xlsx") {
    const wb = new ExcelJS.Workbook();
    wb.creator = "AltBank ARAF";
    wb.created = ctx.now;
    const s = wb.addWorksheet("Summary");
    s.columns = [{ width: 36 }, { width: 24 }];
    s.addRow(["WakeelBoost report"]).font = { bold: true, size: 14 };
    s.addRow(["Generated", formatLagos(ctx.now)]);
    s.addRow(["Period", period]);
    s.addRow(["Scope", scope]);
    s.addRow([]);
    for (const [k, v] of [
      ["Created", r.totals.created],
      ["Submitted", r.totals.submitted],
      ["Completed", r.totals.completed],
      ["Rejected", r.totals.rejected],
      ["Open now", r.totals.open_now],
      ["Amount in progress (NGN)", naira(r.totals.amount_in_progress)],
      ["Disbursed (NGN)", naira(r.totals.disbursed_kobo)],
      ["Average days to disbursement", r.totals.avg_days_to_disbursement ?? "—"],
    ] as [string, string | number][]) s.addRow([k, v]);
    const stages = wb.addWorksheet("By stage");
    head(stages, [
      ["Stage", 30],
      ["Cases", 10],
      ["Requested (NGN)", 18],
    ]);
    for (const x of r.byStage) {
      const row = stages.addRow([x.label, x.count, naira(x.amountKobo)]);
      row.getCell(3).numFmt = "#,##0.00";
    }
    const people = wb.addWorksheet("By initiator");
    head(people, [
      ["Initiator", 26],
      ["Cases", 10],
      ["Open", 10],
      ["Completed", 11],
      ["Rejected", 10],
      ["Open value (NGN)", 18],
      ["Total value (NGN)", 18],
    ]);
    for (const x of r.byInitiator) {
      const row = people.addRow([x.name, x.total, x.open, x.completed, x.rejected, naira(x.open_kobo), naira(x.total_kobo)]);
      row.getCell(6).numFmt = "#,##0.00";
      row.getCell(7).numFmt = "#,##0.00";
    }
    const aging = wb.addWorksheet("Aging");
    head(aging, [
      ["Time with current owner", 24],
      ["Cases", 10],
    ]);
    for (const x of r.aging) aging.addRow([x.bucket, x.count]);
    const body = Buffer.from(await wb.xlsx.writeBuffer());
    return new NextResponse(new Uint8Array(body), {
      headers: { ...common, "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${name}.xlsx"` },
    });
  }

  const body =
    "\uFEFF" +
    [
      csvBlock(["WakeelBoost report"], [["Period", period], ["Scope", scope], ["Generated", formatLagos(ctx.now)]]),
      csvBlock(
        ["Metric", "Value"],
        [
          ["Created", r.totals.created],
          ["Submitted", r.totals.submitted],
          ["Completed", r.totals.completed],
          ["Rejected", r.totals.rejected],
          ["Open now", r.totals.open_now],
          ["Amount in progress (NGN)", naira(r.totals.amount_in_progress)],
          ["Disbursed (NGN)", naira(r.totals.disbursed_kobo)],
          ["Average days to disbursement", r.totals.avg_days_to_disbursement ?? ""],
        ],
      ),
      csvBlock(
        ["Stage", "Cases", "Requested (NGN)"],
        r.byStage.map((x) => [x.label, x.count, naira(x.amountKobo)]),
      ),
      csvBlock(
        ["Initiator", "Cases", "Open", "Completed", "Rejected", "Open value (NGN)", "Total value (NGN)"],
        r.byInitiator.map((x) => [x.name, x.total, x.open, x.completed, x.rejected, naira(x.open_kobo), naira(x.total_kobo)]),
      ),
      csvBlock(
        ["Time with current owner", "Cases"],
        r.aging.map((x) => [x.bucket, x.count]),
      ),
    ].join("\r\n");
  return new NextResponse(body, { headers: { ...common, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}.csv"` } });
}
