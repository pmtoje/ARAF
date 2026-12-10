import Link from "next/link";
import { redirect } from "next/navigation";
import { AlarmClock, Banknote, Inbox, ListChecks, UserX } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { wakeelboostAccess, wbOpenTasks, wbOverview } from "@/server/wakeelboost/views";
import { STAGE_LABELS, type Stage } from "@/server/domain/stages";
import { formatKobo } from "@/server/money";
import { formatDuration, formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StageChip } from "@/components/Status";
import { Avatar, StatTile, TileRow } from "@/components/ui/Tiles";

export const metadata = { title: "WakeelBoost oversight" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

export default async function WakeelboostOversight() {
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.oversight) redirect("/forbidden");
  const [tasks, overview] = await Promise.all([wbOpenTasks(db, session.staffId, access, { limit: 1000 }), wbOverview(db, session.staffId, access)]);
  const unassigned = tasks.filter((t) => !t.assignee_name);
  const overdue = tasks.filter((t) => t.target_hours !== null && t.waiting_secs > t.target_hours * 3600);
  const value = tasks.reduce((sum, t) => sum + BigInt(t.requested_amount_kobo ?? 0), 0n).toString();
  const byStage = new Map<string, { count: number; total: number; max: number; overdue: number }>();
  for (const t of tasks) {
    const b = byStage.get(t.stage) ?? { count: 0, total: 0, max: 0, overdue: 0 };
    b.count += 1;
    b.total += t.waiting_secs;
    b.max = Math.max(b.max, t.waiting_secs);
    if (t.target_hours !== null && t.waiting_secs > t.target_hours * 3600) b.overdue += 1;
    byStage.set(t.stage, b);
  }
  const bottlenecks = [...byStage.entries()].sort((a, b) => b[1].total / b[1].count - a[1].total / a[1].count);
  const oldest = [...tasks].sort((a, b) => b.waiting_secs - a.waiting_secs).slice(0, 20);

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Oversight"
        intro={`Where WakeelBoost work is waiting across ${access.regions?.length ? access.regions.join(", ") : "the bank"}. Read-only: act through the normal workflow where you hold that role.`}
        actions={
          <span className="row">
            <Link className="btn" href="/wakeelboost/queue">
              <Inbox {...ic} /> My queue
            </Link>
            <Link className="btn" href="/wakeelboost/reports">
              <ListChecks {...ic} /> Reports
            </Link>
          </span>
        }
      />
      <TileRow label="Oversight at a glance">
        <StatTile tone="yellow" icon={<Inbox {...ic} />} label="Open tasks" value={tasks.length} hint={`${overview.totals.in_progress} cases in progress`} />
        <StatTile tone="red" icon={<AlarmClock {...ic} />} label="Past service time" value={overdue.length} hint={overdue.length ? "See the oldest below" : "Nothing overdue"} />
        <StatTile tone="blue" icon={<UserX {...ic} />} label="Unassigned" value={unassigned.length} hint={unassigned.length ? "Needs an owner" : "Every task assigned"} />
        <StatTile tone="green" icon={<Banknote {...ic} />} label="Value in open tasks" value={formatKobo(value)} hint="Requested amounts" privateValue />
        <StatTile tone="neutral" icon={<AlarmClock {...ic} />} label="Waiting over 7 days" value={overview.totals.over_seven_days} hint="Cases with an open task" />
      </TileRow>

      <div className="grid-2" style={{ marginTop: "var(--space-4)" }}>
        <section className="card" aria-labelledby="h-bottlenecks">
          <h2 id="h-bottlenecks">Bottlenecks by stage</h2>
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Stage</th>
                <th scope="col" className="num">Open</th>
                <th scope="col" className="num">Average wait</th>
                <th scope="col" className="num">Longest</th>
                <th scope="col" className="num">Overdue</th>
              </tr>
            </thead>
            <tbody>
              {bottlenecks.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted">
                    No open WakeelBoost tasks.
                  </td>
                </tr>
              ) : (
                bottlenecks.map(([stage, b]) => (
                  <tr key={stage}>
                    <td>{STAGE_LABELS[stage as Stage] ?? stage.replace(/_/g, " ")}</td>
                    <td className="num">{b.count}</td>
                    <td className="num">{formatDuration((b.total / b.count) * 1000)}</td>
                    <td className="num">{formatDuration(b.max * 1000)}</td>
                    <td className="num">{b.overdue}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>

        <section className="card" aria-labelledby="h-unassigned">
          <h2 id="h-unassigned">Waiting longest</h2>
          <ul className="plain-list small">
            {oldest.length === 0 ? (
              <li className="muted">Nothing waiting.</li>
            ) : (
              oldest.map((t) => (
                <li key={t.task_id}>
                  <Link className="mono" href={`/requests/${t.application_id}?task=${t.task_id}`}>
                    {t.ref}
                  </Link>{" "}
                  · {t.customer_name ?? "—"} · {STAGE_LABELS[t.stage] ?? t.stage} · <strong>{formatDuration(t.waiting_secs * 1000)}</strong>
                  {t.assignee_name ? ` · ${t.assignee_name}` : " · unassigned"}
                </li>
              ))
            )}
          </ul>
        </section>
      </div>

      <section aria-labelledby="h-open" style={{ marginTop: "var(--space-4)" }}>
        <div className="section-head">
          <h2 id="h-open">Open tasks</h2>
          <span className="count">{tasks.length}</span>
        </div>
        <div className="card">
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Request</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Stage</th>
                  <th scope="col">Holder</th>
                  <th scope="col">Entered</th>
                  <th scope="col" className="num">Waiting</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {tasks.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="muted">
                      No open WakeelBoost tasks.
                    </td>
                  </tr>
                ) : (
                  tasks.slice(0, 100).map((t) => {
                    const late = t.target_hours !== null && t.waiting_secs > t.target_hours * 3600;
                    return (
                      <tr key={t.task_id}>
                        <td>
                          <Link className="mono" href={`/requests/${t.application_id}?task=${t.task_id}`}>
                            {t.ref}
                          </Link>
                        </td>
                        <td>
                          <span className="row" style={{ gap: 8 }}>
                            <Avatar name={t.customer_name} size={24} />
                            {t.customer_name ?? "—"}
                          </span>
                        </td>
                        <td>
                          <StageChip stage={t.stage} status="IN_PROGRESS" />
                        </td>
                        <td className="small">{t.assignee_name ?? <span className="pill pill-red">Unassigned</span>}</td>
                        <td className="small muted">{formatLagos(t.entered_at)}</td>
                        <td className="num">
                          <span className={`badge ${late ? "badge-red" : ""}`}>{formatDuration(t.waiting_secs * 1000)}</span>
                        </td>
                        <td>
                          <Link className="btn btn-sm" href={`/requests/${t.application_id}?task=${t.task_id}`}>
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
      </section>
    </>
  );
}
