import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowRight, CheckCircle2, Inbox, RotateCcw } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { reviewedRequests } from "@/server/domain/views";
import { ACTION_LABELS, STAGE_LABELS, type Stage, type TaskAction } from "@/server/domain/stages";
import { formatKobo } from "@/server/money";
import { formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StageChip } from "@/components/Status";
import { StatTile, TileRow } from "@/components/ui/Tiles";
import { wakeelboostAccess, WB_WORKFLOW, wbOpenTasks } from "@/server/wakeelboost/views";

export const metadata = { title: "WakeelBoost processed requests" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

export default async function WakeelboostProcessed({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const [all, waiting] = await Promise.all([
    reviewedRequests(db, session.staffId, { workflow: WB_WORKFLOW }),
    wbOpenTasks(db, session.staffId, access, { mine: true, limit: 12 }),
  ]);
  const filter = sp.show === "open" || sp.show === "disbursed" ? sp.show : "all";
  const rows = all.filter((r) => (filter === "disbursed" ? r.disbursed_kobo !== null : filter === "open" ? r.disbursed_kobo === null && !["REJECTED", "WITHDRAWN", "EXPIRED"].includes(r.stage) : true));
  const disbursed = all.filter((r) => r.disbursed_kobo !== null);
  const open = all.filter((r) => r.disbursed_kobo === null && !["REJECTED", "WITHDRAWN", "EXPIRED"].includes(r.stage));

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Processed requests"
        intro="WakeelBoost requests you reviewed, approved or were assigned, with where each one is now. Waiting tasks are shown first."
        actions={
          <Link className="btn" href="/wakeelboost/queue">
            <Inbox {...ic} /> My queue
          </Link>
        }
      />
      <TileRow label="Processed at a glance">
        <StatTile tone="yellow" icon={<Inbox {...ic} />} label="Processed" value={all.length} hint="Decided or assigned" />
        <StatTile tone="blue" icon={<RotateCcw {...ic} />} label="In progress" value={open.length} href="/wakeelboost/processed?show=open" />
        <StatTile tone="green" icon={<CheckCircle2 {...ic} />} label="Disbursed" value={disbursed.length} href="/wakeelboost/processed?show=disbursed" />
        <StatTile tone="red" icon={<Inbox {...ic} />} label="Waiting for you" value={waiting.length} href="/wakeelboost/queue" />
      </TileRow>

      {waiting.length > 0 && (
        <section aria-labelledby="h-waiting" style={{ marginTop: "var(--space-4)" }}>
          <div className="section-head">
            <h2 id="h-waiting">Waiting for your action</h2>
            <span className="count">{waiting.length}</span>
          </div>
          <div className="card">
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th scope="col">Request</th>
                    <th scope="col">Customer</th>
                    <th scope="col">Stage</th>
                    <th scope="col" className="num">Amount</th>
                    <th scope="col">Assigned</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {waiting.map((t) => (
                    <tr key={t.task_id}>
                      <td>
                        <Link className="mono" href={`/requests/${t.application_id}?task=${t.task_id}`}>
                          {t.ref}
                        </Link>
                      </td>
                      <td>{t.customer_name ?? "—"}</td>
                      <td>
                        <StageChip stage={t.stage} status="IN_PROGRESS" />
                      </td>
                      <td className="num" data-private="">
                        {formatKobo(t.requested_amount_kobo)}
                      </td>
                      <td className="small muted">{formatLagos(t.entered_at)}</td>
                      <td>
                        <Link className="btn btn-sm" href={`/requests/${t.application_id}?task=${t.task_id}`}>
                          Open <ArrowRight {...ic} />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      <div className="section-head" style={{ marginTop: "var(--space-4)" }}>
        <h2>Processed requests</h2>
        <span className="count">{rows.length}</span>
      </div>
      <nav className="tabs" aria-label="Show">
        <Link className="tab" href="/wakeelboost/processed" aria-current={filter === "all" ? "page" : undefined}>
          All ({all.length})
        </Link>
        <Link className="tab" href="/wakeelboost/processed?show=open" aria-current={filter === "open" ? "page" : undefined}>
          In progress ({open.length})
        </Link>
        <Link className="tab" href="/wakeelboost/processed?show=disbursed" aria-current={filter === "disbursed" ? "page" : undefined}>
          Disbursed ({disbursed.length})
        </Link>
      </nav>
      <div className="card">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Customer</th>
                <th scope="col">Stage</th>
                <th scope="col">My latest decision</th>
                <th scope="col">Current owner</th>
                <th scope="col" className="num">Amount</th>
                <th scope="col">Updated</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="muted">
                    No WakeelBoost requests in this view.
                  </td>
                </tr>
              ) : (
                rows.map((r) => {
                  const d = r.my_decision as { stage?: string; action?: string; at?: string } | null;
                  return (
                    <tr key={r.id}>
                      <td>
                        <Link className="mono" href={`/requests/${r.id}`}>
                          {r.ref}
                        </Link>
                      </td>
                      <td>{r.customer_name ?? "—"}</td>
                      <td>
                        <StageChip stage={r.stage as Stage} status={r.status} />
                      </td>
                      <td className="small">
                        {d ? (
                          <>
                            {ACTION_LABELS[d.action as TaskAction] ?? d.action}
                            <div className="small muted">{STAGE_LABELS[d.stage as Stage] ?? d.stage}</div>
                          </>
                        ) : (
                          <span className="muted">Assigned</span>
                        )}
                      </td>
                      <td className="small">{r.owner_name ?? <span className="muted">—</span>}</td>
                      <td className="num" data-private="">
                        {formatKobo(r.requested_amount_kobo)}
                      </td>
                      <td className="small muted">{formatLagos(r.updated_at)}</td>
                      <td>
                        <Link className="btn btn-sm" href={`/requests/${r.id}`}>
                          Open
                        </Link>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
