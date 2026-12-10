import Link from "next/link";
import { redirect } from "next/navigation";
import { AlarmClock, Banknote, ClipboardList, FilePen, FileText, Inbox, ListChecks } from "lucide-react";
import { requireUser } from "../../_lib/auth";
import { db } from "@/server/db";
import { WB_GROUP_LABELS, wakeelboostAccess, wbOverview } from "@/server/wakeelboost/views";
import { formatKobo } from "@/server/money";
import { formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StageChip } from "@/components/Status";
import { Avatar, StatTile, TileRow } from "@/components/ui/Tiles";

export const metadata = { title: "WakeelBoost overview" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

export default async function WakeelboostOverview() {
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const o = await wbOverview(db, session.staffId, access);
  const g = o.groups;

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Overview"
        intro="WakeelBoost cases are part of the same ARAF workflow and audit trail. This workspace gathers them in one place: what is open, where it is waiting and what is in progress. Open a case to work it on the standard request page."
        actions={
          <Link className="btn btn-primary" href="/wakeelboost/requests">
            <ClipboardList {...ic} /> All WakeelBoost requests
          </Link>
        }
      />

      <TileRow label="WakeelBoost at a glance">
        <StatTile tone="blue" icon={<Inbox {...ic} />} label="Open cases" value={o.totals.in_progress} hint={`${o.totals.total} in total`} href="/wakeelboost/requests?group=review" />
        <StatTile tone="yellow" icon={<FilePen {...ic} />} label="Drafts" value={o.totals.drafts} hint={o.totals.drafts ? "Waiting to be submitted" : "No drafts"} href="/wakeelboost/requests?group=draft" />
        <StatTile tone="red" icon={<AlarmClock {...ic} />} label="Waiting over 7 days" value={o.totals.over_seven_days} hint={o.totals.over_seven_days ? "With an open task" : "Everything is moving"} />
        <StatTile tone="green" icon={<Banknote {...ic} />} label="Amount in progress" value={formatKobo(o.totals.amount_in_progress)} hint="Requested amounts" privateValue />
      </TileRow>

      <TileRow label="Workflow position">
        <StatTile tone="neutral" icon={<ClipboardList {...ic} />} label={WB_GROUP_LABELS.review} value={g.review} href="/wakeelboost/requests?group=review" />
        <StatTile tone="yellow" icon={<ListChecks {...ic} />} label={WB_GROUP_LABELS.approval} value={g.approval} href="/wakeelboost/requests?group=approval" />
        <StatTile tone="blue" icon={<FileText {...ic} />} label={WB_GROUP_LABELS.offer} value={g.offer} href="/wakeelboost/requests?group=offer" />
        <StatTile tone="violet" icon={<Banknote {...ic} />} label={WB_GROUP_LABELS.disbursement} value={g.disbursement} href="/wakeelboost/requests?group=disbursement" />
        <StatTile tone="neutral" icon={<ListChecks {...ic} />} label={WB_GROUP_LABELS.closed} value={g.closed} href="/wakeelboost/requests?group=closed" />
      </TileRow>

      <div className="grid-2" style={{ marginTop: "var(--space-4)" }}>
        <section className="card" aria-labelledby="h-stages">
          <div className="card-head">
            <h2 id="h-stages">By stage</h2>
            <Link className="small" href="/wakeelboost/requests">
              All requests
            </Link>
          </div>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Stage</th>
                  <th scope="col" className="num">Cases</th>
                  <th scope="col" className="num">Requested</th>
                </tr>
              </thead>
              <tbody>
                {o.byStage.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="muted">
                      No WakeelBoost cases yet.
                    </td>
                  </tr>
                ) : (
                  o.byStage.map((s) => (
                    <tr key={s.stage}>
                      <td>
                        <Link href={`/wakeelboost/requests?stage=${s.stage}`}>{s.label}</Link>
                      </td>
                      <td className="num">{s.count}</td>
                      <td className="num" data-private="">
                        {formatKobo(s.amountKobo)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card" aria-labelledby="h-actions">
          <div className="card-head">
            <h2 id="h-actions">Needs attention</h2>
            <Link className="small" href="/wakeelboost/documents">
              Documents
            </Link>
          </div>
          <ul className="plain-list">
            <li>
              Corrections requested: <strong>{o.totals.awaiting_correction}</strong>
            </li>
            <li>
              At business and credit review: <strong>{g.review}</strong>
            </li>
            <li>
              Awaiting approval: <strong>{g.approval}</strong>
            </li>
            <li>
              Offer and pack preparation: <strong>{g.offer}</strong>
            </li>
            <li>
              Disbursement and closure: <strong>{g.disbursement}</strong>
            </li>
          </ul>
          <p className="small muted" style={{ marginBottom: 0 }}>
            {access.oversight ? "Showing every WakeelBoost case" : "Showing the WakeelBoost cases you initiated, supervise or were assigned"}
            {access.regions?.length ? ` in ${access.regions.join(", ")}` : ""}.
          </p>
        </section>
      </div>

      <section aria-labelledby="h-recent" style={{ marginTop: "var(--space-4)" }}>
        <div className="section-head">
          <h2 id="h-recent">Recently updated</h2>
          <span className="count">{o.recent.length}</span>
        </div>
        {o.recent.length === 0 ? (
          <p className="qempty">
            <ClipboardList className="icon" aria-hidden="true" />
            No WakeelBoost cases in your scope yet.
          </p>
        ) : (
          <ul className="item-list">
            {o.recent.map((r) => (
              <li key={r.id} className="item-card offer-card">
                <Avatar name={r.customer_name} />
                <span className="who">
                  <Link className="card-link" href={`/requests/${r.id}`}>
                    <b>{r.customer_name ?? "Customer not entered yet"}</b>
                  </Link>
                  <span className="sub">
                    <span className="mono">{r.ref}</span>
                    {r.product_label ? ` · ${r.product_label}` : ""}
                    {r.initiator_name ? ` · ${r.initiator_name}` : ""}
                  </span>
                  <span className="sub">Updated {formatLagos(r.updated_at)}</span>
                </span>
                <span className="amount" data-private="">
                  {formatKobo(r.amount_kobo)}
                  <small>requested</small>
                </span>
                <span className="mid">
                  <StageChip stage={r.stage} status={r.status} />
                  <span className="sub owner-line">{r.owner_name ? <>With <b>{r.owner_name}</b></> : <span className="muted">No open task</span>}</span>
                </span>
                <span className="acts">
                  <Link className="btn btn-sm" href={`/requests/${r.id}`}>
                    Open
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
