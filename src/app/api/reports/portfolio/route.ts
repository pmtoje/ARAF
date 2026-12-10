import { NextResponse } from "next/server";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { auditOutsideTx } from "@/server/audit";
import { lagosDate } from "@/server/time";
import { PF_LEVELS, portfolio, portfolioScope, type PfFilter } from "@/server/portfolio";
import { portfolioXlsx } from "@/server/portfolio-xlsx";

/** Excel download of the portfolio dashboard, in the viewer's scope and drill-down. No customer identifiers. */
export async function GET(req: Request) {
  const { session, ctx } = await requireUser();
  const sp = new URL(req.url).searchParams;
  const filter: PfFilter = {};
  for (const lv of PF_LEVELS) {
    const v = sp.get(lv);
    if (v) filter[lv] = v;
  }
  const scope = await portfolioScope(db, session.staffId);
  const p = await portfolio(db, scope, filter, ctx.now);
  await auditOutsideTx(ctx, { action: "REPORT_EXPORT", details: { report: "PORTFOLIO", format: "xlsx", filter, facilities: p.facts.length } });
  const label = [scope.kind === "ALL" ? "Bank-wide" : scope.kind === "STAFF" ? scope.label : "None", ...PF_LEVELS.map((lv) => filter[lv]).filter(Boolean)].join(" › ");
  const body = await portfolioXlsx(p, ctx.now, label);
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="portfolio-${lagosDate(ctx.now)}.xlsx"`,
    },
  });
}
