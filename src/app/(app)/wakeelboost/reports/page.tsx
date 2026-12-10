import Link from "next/link";
import { redirect } from "next/navigation";
import { AlarmClock, Banknote, CheckCircle2, Download, FileSpreadsheet, FileText, Inbox, XCircle } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { wakeelboostAccess, wbReport } from "@/server/wakeelboost/views";
import { formatKobo } from "@/server/money";
import { PageHeader } from "@/components/PageHeader";
import { StatTile, TileRow } from "@/components/ui/Tiles";

export const metadata = { title: "WakeelBoost reports" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;
const PERIODS: [string, string][] = [
  ["30", "Last 30 days"],
  ["90", "Last 90 days"],
  ["365", "Last 12 months"],
  ["0", "All time"],
];

export default async function WakeelboostReports({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const days = PERIODS.some(([d]) => d === sp.days) ? Number(sp.days) : 30;
  const r = await wbReport(db, session.staffId, access, { sinceDays: days });
  const query = `days=${days}`;

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Reports"
        intro={`WakeelBoost origination, workflow position, disbursements and aging. ${access.oversight ? (access.regions?.length ? `Scoped to ${access.regions.join(", ")}.` : "Bank-wide.") : "Scoped to the cases you initiated, supervise or were assigned."}`}
        actions={
          <span className="row">
            <a className="btn" href={`/api/wakeelboost/export?dataset=report&${query}&format=csv`}>
              <Download {...ic} /> CSV
            </a>
            <a className="btn btn-primary" href={`/api/wakeelboost/export?dataset=report&${query}&format=xlsx`}>
              <FileSpreadsheet {...ic} /> Excel
            </a>
          </span>
        }
      />

      <nav className="tabs" aria-label="Period">
        {PERIODS.map(([d, label]) => (
          <Link key={d} className="tab" href={`/wakeelboost/reports?days=${d}`} aria-current={String(days) === d ? "page" : undefined}>
            {label}
          </Link>
        ))}
      </nav>

      <TileRow label="Period summary">
        <StatTile tone="blue" icon={<FileText {...ic} />} label="Created" value={r.totals.created} hint={PERIODS.find(([d]) => Number(d) === days)?.[1]} />
        <StatTile tone="yellow" icon={<Inbox {...ic} />} label="Submitted" value={r.totals.submitted} />
        <StatTile tone="green" icon={<CheckCircle2 {...ic} />} label="Completed" value={r.totals.completed} />
        <StatTile tone="red" icon={<XCircle {...ic} />} label="Rejected" value={r.totals.rejected} />
        <StatTile tone="violet" icon={<Banknote {...ic} />} label="Disbursed" value={formatKobo(r.totals.disbursed_kobo)} hint={r.totals.avg_days_to_disbursement ? `${r.totals.avg_days_to_disbursement} days average to disbursement` : undefined} privateValue />
        <StatTile tone="neutral" icon={<AlarmClock {...ic} />} label="Open now" value={r.totals.open_now} hint={`${formatKobo(r.totals.amount_in_progress)} requested`} />
      </TileRow>

      <div className="grid-2" style={{ marginTop: "var(--space-4)" }}>
        <section className="card" aria-labelledby="h-age">
          <h2 id="h-age">Aging of open cases</h2>
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Time with the current owner</th>
                <th scope="col" className="num">Cases</th>
              </tr>
            </thead>
            <tbody>
              {r.aging.map((a) => (
                <tr key={a.bucket}>
                  <td>{a.bucket}</td>
                  <td className="num">{a.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="card" aria-labelledby="h-stages">
          <h2 id="h-stages">By stage</h2>
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Stage</th>
                <th scope="col" className="num">Cases</th>
                <th scope="col" className="num">Requested</th>
              </tr>
            </thead>
            <tbody>
              {r.byStage.length === 0 ? (
                <tr>
                  <td colSpan={3} className="muted">
                    No cases yet.
                  </td>
                </tr>
              ) : (
                r.byStage.map((s) => (
                  <tr key={s.stage}>
                    <td>{s.label}</td>
                    <td className="num">{s.count}</td>
                    <td className="num" data-private="">
                      {formatKobo(s.amountKobo)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>
      </div>

      <section aria-labelledby="h-initiators" style={{ marginTop: "var(--space-4)" }}>
        <div className="section-head">
          <h2 id="h-initiators">By initiator</h2>
          <span className="count">{r.byInitiator.length}</span>
        </div>
        <div className="card">
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Initiator</th>
                  <th scope="col" className="num">Cases</th>
                  <th scope="col" className="num">Open</th>
                  <th scope="col" className="num">Completed</th>
                  <th scope="col" className="num">Rejected</th>
                  <th scope="col" className="num">Open value</th>
                  <th scope="col" className="num">Total value</th>
                </tr>
              </thead>
              <tbody>
                {r.byInitiator.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="muted">
                      No WakeelBoost cases in this period.
                    </td>
                  </tr>
                ) : (
                  r.byInitiator.map((x) => (
                    <tr key={x.id}>
                      <td>{x.name}</td>
                      <td className="num">{x.total}</td>
                      <td className="num">{x.open}</td>
                      <td className="num">{x.completed}</td>
                      <td className="num">{x.rejected}</td>
                      <td className="num" data-private="">
                        {formatKobo(x.open_kobo)}
                      </td>
                      <td className="num" data-private="">
                        {formatKobo(x.total_kobo)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </>
  );
}
