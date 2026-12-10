import Link from "next/link";
import { redirect } from "next/navigation";
import { AlarmClock, ArrowRight, Banknote, Inbox, ListChecks } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { wakeelboostAccess, wbOpenTasks } from "@/server/wakeelboost/views";
import { formatKobo } from "@/server/money";
import { formatDuration, formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StageChip } from "@/components/Status";
import { Avatar, StatTile, TileRow } from "@/components/ui/Tiles";

export const metadata = { title: "WakeelBoost queue" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

export default async function WakeelboostQueue({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const tasks = await wbOpenTasks(db, session.staffId, access, { mine: true, stage: sp.stage || null, limit: 500 });
  const overdue = tasks.filter((t) => t.target_hours !== null && t.waiting_secs > t.target_hours * 3600);
  const value = tasks.reduce((sum, t) => sum + BigInt(t.requested_amount_kobo ?? 0), 0n).toString();
  const oldest = tasks[0] ?? null;

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="My queue"
        intro="WakeelBoost tasks assigned to you. Opening one takes you to the case page, where the decision, documents and history live."
        actions={
          <Link className="btn" href="/wakeelboost/requests">
            <ListChecks {...ic} /> All WVK requests
          </Link>
        }
      />
      <TileRow label="Queue at a glance">
        <StatTile tone="yellow" icon={<Inbox {...ic} />} label="Waiting for you" value={tasks.length} hint={tasks.length ? "Oldest first" : "Nothing assigned"} />
        <StatTile tone="red" icon={<AlarmClock {...ic} />} label="Past service time" value={overdue.length} hint={overdue.length ? "Open these first" : "Nothing overdue"} />
        <StatTile tone="green" icon={<Banknote {...ic} />} label="Value in your queue" value={formatKobo(value)} hint="Requested amounts" privateValue />
        <StatTile tone="neutral" icon={<AlarmClock {...ic} />} label="Oldest item" value={oldest ? formatDuration(oldest.waiting_secs * 1000) : "—"} hint={oldest ? oldest.ref : "No open tasks"} />
      </TileRow>

      <form className="card" method="get" style={{ marginBottom: 16 }} aria-label="Filter WakeelBoost queue">
        <div className="row">
          <div className="field" style={{ minWidth: 220 }}>
            <label htmlFor="stage">Stage</label>
            <select id="stage" name="stage" defaultValue={sp.stage ?? ""}>
              <option value="">Any stage</option>
              {[...new Set(tasks.map((t) => t.stage))].map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </div>
          <button className="btn btn-primary">Apply</button>
          <Link className="btn btn-ghost" href="/wakeelboost/queue">
            Reset
          </Link>
          <span className="small muted" style={{ marginLeft: "auto" }}>
            {tasks.length} {tasks.length === 1 ? "task" : "tasks"}
          </span>
        </div>
      </form>

      <div className="card">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Customer</th>
                <th scope="col">Stage</th>
                <th scope="col">Required action</th>
                <th scope="col" className="num">Amount</th>
                <th scope="col">Waiting</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {tasks.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">
                    Nothing is waiting for you right now.
                  </td>
                </tr>
              ) : (
                tasks.map((t) => {
                  const late = t.target_hours !== null && t.waiting_secs > t.target_hours * 3600;
                  return (
                    <tr key={t.task_id}>
                      <td>
                        <Link className="mono" href={`/requests/${t.application_id}?task=${t.task_id}`}>
                          {t.ref}
                        </Link>
                        <div className="small muted">{t.assignee_role.replace(/_/g, " ")}</div>
                      </td>
                      <td>
                        <span className="row" style={{ gap: 8 }}>
                          <Avatar name={t.customer_name} size={26} />
                          {t.customer_name ?? <span className="muted">—</span>}
                        </span>
                      </td>
                      <td>
                        <StageChip stage={t.stage} status="IN_PROGRESS" />
                      </td>
                      <td className="small">{t.required_action}</td>
                      <td className="num" data-private="">
                        {formatKobo(t.requested_amount_kobo)}
                      </td>
                      <td className="small">
                        <span className={`badge ${late ? "badge-red" : ""}`}>
                          <AlarmClock {...ic} /> {formatDuration(t.waiting_secs * 1000)}
                        </span>
                        <div className="small muted">since {formatLagos(t.entered_at)}</div>
                      </td>
                      <td>
                        <Link className="btn btn-sm" href={`/requests/${t.application_id}?task=${t.task_id}`}>
                          Open <ArrowRight {...ic} />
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
