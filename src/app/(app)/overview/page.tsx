import Link from "next/link";
import { AlarmClock, ArrowRight, BadgeCheck, CheckCheck, FilePlus2, Inbox, Send, ThumbsUp } from "lucide-react";
import { Avatar, StatTile, TileRow } from "@/components/ui/Tiles";
import { formatKobo } from "@/server/money";
import { requireUser } from "../../_lib/auth";
import { db } from "@/server/db";
import { initiatorFigures, myDrafts, myPipeline, myReturned, myStageTimes, PERIOD_LABEL, type HomePeriod } from "@/server/domain/home";
import { actionQueue } from "@/server/domain/views";
import { icQueue } from "@/server/domain/invoice-confirmation";
import { PRIORITY_ORDER, priorityClassifier } from "@/server/domain/queue-priority";
import { isInitiatorRole } from "@/server/domain/roles";
import { insuranceInstruction } from "@/server/domain/insurance";
import { InsuranceCard } from "../requests/[id]/InsuranceCard";
import { STAGE_LABELS, STAGES, type Stage } from "@/server/domain/stages";
import { formatDuration, formatLagos, lagosParts, fromLagos } from "@/server/time";

const formatDateLong = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", weekday: "long", day: "numeric", month: "long" }).format(d);
import { DeleteDraft } from "./DeleteDraft";

export const metadata = { title: "Overview" };

const PERIODS: HomePeriod[] = ["today", "week", "month", "year"];
const greeting = (now: Date) => {
  const h = lagosParts(now).hour;
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
};

/**
 * Personal home: what is my responsibility, what needs me, what next, how am I doing, where is my work.
 * Every figure comes from records; a first-time user sees genuine zeros.
 */
export default async function Overview({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const { session, roles } = await requireUser();
  const ws = session.activeRole;
  const sp = await searchParams;
  const period = (PERIODS as string[]).includes(sp.period ?? "") ? (sp.period as HomePeriod) : "today";
  const now = new Date();
  const first = session.fullName.split(/\s+/)[0];
  const initiator = (isInitiatorRole(ws) || ["TEAM_LEAD", "UNIT_HEAD", "MERCHANT_OFFICER_LEAD", "MERCHANT_OFFICER_HEAD"].includes(ws ?? "")) && ws !== "DELIGHT_OFFICER";
  const queue = await actionQueue(db, session.staffId, { all: true });
  const classify = await priorityClassifier(db, now);
  const ranked = queue.rows.map((r) => ({ ...r, p: classify(r) })).sort((a, b) => PRIORITY_ORDER.indexOf(a.p) - PRIORITY_ORDER.indexOf(b.p) || new Date(a.assigned_at).getTime() - new Date(b.assigned_at).getTime());
  const overdue = ranked.filter((r) => r.p === "OVERDUE").length;
  const l = lagosParts(now);
  const monthStart = fromLagos(l.year, l.month, 1);
  const decidedThisMonth = Number((await db.query("SELECT count(*) AS n FROM decisions WHERE actor_id = $1 AND created_at >= $2", [session.staffId, monthStart])).rows[0].n);
  const figures = initiator ? await initiatorFigures(db, session.staffId, period, now) : null;
  const drafts = initiator ? await myDrafts(db, session.staffId) : [];
  const returned = initiator ? await myReturned(db, session.staffId) : [];
  const stageIdx = (st: string) => { const i = (STAGES as readonly string[]).indexOf(st); return i < 0 ? 999 : i; };
  const pipeline = initiator ? (await myPipeline(db, session.staffId)).sort((a, b) => stageIdx(a.stage) - stageIdx(b.stage)) : [];
  const times = initiator ? (await myStageTimes(db, session.staffId, period, now)).sort((a, b) => stageIdx(a.stage) - stageIdx(b.stage)) : [];
  // Takaful insurance the initiator must process and confirm after final approval.
  const insuranceDue = initiator
    ? (
        await Promise.all(
          (
            await db.query<{ id: string }>(
              `SELECT a.id FROM applications a WHERE a.initiator_id = $1 AND a.stage IN ('OFFER_PREPARATION','DISBURSEMENT_CORRECTION')
                 AND NOT EXISTS (SELECT 1 FROM closing_confirmations c WHERE c.application_id = a.id AND c.code = 'INSURANCE_TRANSACTIONS')
               ORDER BY a.updated_at`,
              [session.staffId],
            )
          ).rows.map((r) => insuranceInstruction(db, r.id)),
        )
      ).filter((x): x is NonNullable<typeof x> => !!x)
    : [];
  const next = ranked[0] ?? null;
  const icOfficer = roles.includes("INVOICE_CONFIRMATION_OFFICER");
  const icPending = icOfficer ? await icQueue(db, session.staffId, roles.includes("SUPER_ADMIN"), ["PENDING"]) : [];
  const waiting = (r: (typeof ranked)[number]) => formatDuration(now.getTime() - new Date(r.assigned_at).getTime());
  const flag = (r: (typeof ranked)[number]) =>
    r.p === "OVERDUE" ? <span className="badge badge-red">Overdue</span> : r.p === "URGENT" ? <span className="badge badge-warn">Needs attention</span> : r.p === "RETURNED" ? <span className="badge badge-yellow">Returned</span> : r.p === "NEW" ? <span className="badge badge-blue">New</span> : null;
  const funnel = figures ? [{ k: "Submitted", n: figures.initiated.count }, { k: "Approved", n: figures.approved.count }, { k: "Disbursed", n: figures.disbursed.count, hi: true }] : [];
  const funnelMax = Math.max(1, ...funnel.map((f) => f.n));
  const timeMax = Math.max(1, ...times.map((t) => Math.max(t.avgHours, t.targetHours ?? 0)));
  const hrs = (h: number) => (h >= 24 ? `${(h / 24).toFixed(1)}d` : h >= 1 ? `${Math.round(h)}h` : `${Math.max(1, Math.round(h * 60))}m`);
  return (
    <>
      <div className="page-head home-head">
        <div style={{ minWidth: 0 }}>
          <p className="eyebrow">{formatDateLong(now)}</p>
          <h1>
            {greeting(now)}, {first}
          </h1>
          <p>{ranked.length ? `${ranked.length} item${ranked.length === 1 ? "" : "s"} need${ranked.length === 1 ? "s" : ""} you${overdue ? `. ${overdue} ${overdue === 1 ? "is" : "are"} past ${overdue === 1 ? "its" : "their"} service time` : ""}.` : "You're all caught up."}</p>
        </div>
        <div className="row">
          {figures && (
            <nav className="seg" aria-label="Reporting period">
              {PERIODS.map((p) => (
                <Link key={p} href={`/overview?period=${p}`} aria-current={period === p ? "page" : undefined}>
                  {PERIOD_LABEL[p]}
                </Link>
              ))}
            </nav>
          )}
          {initiator && (
            <Link className="btn btn-primary" href="/requests/new">
              <FilePlus2 className="icon" aria-hidden="true" /> New request
            </Link>
          )}
        </div>
      </div>

      {insuranceDue.length > 0 && (
        <section aria-label="Insurance to process" style={{ marginBottom: "var(--space-4)" }}>
          {insuranceDue.map((ins) => (
            <InsuranceCard key={ins.applicationId} ins={ins} canConfirm showRequestLink />
          ))}
        </section>
      )}

      <section className={`focus${next ? "" : " focus-empty"}`} aria-labelledby="h-next">
        <div className="lead">
          <p className="eyebrow">{next ? "Next up" : "Your queue"}</p>
          {next ? (
            <>
              <h2 id="h-next">
                <span className="tnum">{next.ref}</span> · {next.customer_name ?? "Customer not entered yet"}
              </h2>
              <p>
                {STAGE_LABELS[next.stage as Stage]}. {next.required_action.trim().replace(/\.?$/, ".")} Waiting {waiting(next)}
                {next.p === "OVERDUE" ? ", past its service time." : "."}
              </p>
              <Link className="btn btn-primary btn-lg" href={`/requests/${next.application_id}?task=${next.task_id}`}>
                Start this request <ArrowRight className="icon" aria-hidden="true" />
              </Link>
            </>
          ) : (
            <>
              <h2 id="h-next">Nothing is waiting for you</h2>
              <p>New requests that need you will appear here first.</p>
            </>
          )}
        </div>
        <ul className="side">
          {ranked.slice(1, 3).map((r) => (
            <li key={r.task_id}>
              <Link href={`/requests/${r.application_id}?task=${r.task_id}`} className={`srow p-${r.p.toLowerCase()}`}>
                <span className="who">
                  <span className="l1">
                    <b className="tnum">{r.ref}</b> · {r.customer_name ?? "Customer not entered yet"}
                  </span>
                  <span className="small muted">
                    {STAGE_LABELS[r.stage as Stage]} · waiting {waiting(r)}
                  </span>
                </span>
                {flag(r)}
              </Link>
            </li>
          ))}
          <li>
            <Link href="/queue" className="srow all">
              <span className="who">
                <b>{ranked.length ? `See all ${ranked.length} in your Action Queue` : "Open your Action Queue"}</b>
                <span className="small muted">Most pressing first</span>
              </span>
              <ArrowRight className="icon" aria-hidden="true" />
            </Link>
          </li>
        </ul>
      </section>

      {icOfficer && (
        <section className="card" aria-labelledby="h-ic" style={{ marginBottom: "var(--space-4)" }}>
          <div className="card-head">
            <h2 id="h-ic">Invoice confirmations waiting for you</h2>
            <Link className="small" href="/invoice-confirmation">
              Open the queue
            </Link>
          </div>
          {icPending.length ? (
            <ul className="home-list">
              {icPending.map((r) => (
                <li key={r.id}>
                  <Link href={`/invoice-confirmation/${r.id}`} className="home-row">
                    <span className="home-main">
                      <strong>{r.customer_name ?? r.ref}</strong>
                      <span className="small muted">
                        {r.ref} · {r.product_label ?? "WakeelBoost"} · {r.invoice_filename}
                        {r.assigned_at ? ` · waiting ${formatDuration(now.getTime() - new Date(r.assigned_at).getTime())}` : ""}
                      </span>
                    </span>
                    <ArrowRight className="icon" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted" style={{ margin: 0 }}>
              No pending invoice confirmations.
            </p>
          )}
        </section>
      )}

      {figures ? (
        <TileRow label={`Your financing, ${PERIOD_LABEL[period].toLowerCase()}`}>
          <StatTile tone="yellow" icon={<Send />} label="Requested" value={formatKobo(figures.initiated.kobo)} hint={`${figures.initiated.count} submitted · drafts not counted`} privateValue />
          <StatTile tone="blue" icon={<ThumbsUp />} label="Approved" value={formatKobo(figures.approved.kobo)} hint={`${figures.approved.count} final approval${figures.approved.count === 1 ? "" : "s"}`} privateValue />
          <StatTile tone="green" icon={<BadgeCheck />} label="Disbursed" value={formatKobo(figures.disbursed.kobo)} hint={`${figures.disbursed.count} disbursement${figures.disbursed.count === 1 ? "" : "s"} recorded`} privateValue />
          <StatTile tone={overdue ? "red" : "violet"} icon={<Inbox />} label="Awaiting your action" value={ranked.length} hint={overdue ? `${overdue} overdue` : "none overdue"} href="/queue" />
        </TileRow>
      ) : (
        <TileRow label="Your work">
          <StatTile tone="yellow" icon={<Inbox />} label="Awaiting your action" value={ranked.length} hint="Across all your roles" href="/queue" />
          <StatTile tone="red" icon={<AlarmClock />} label="Overdue" value={overdue} hint={overdue ? "Open these first" : "Nothing overdue"} href={overdue ? "/queue?pri=OVERDUE" : undefined} />
          <StatTile tone="green" icon={<CheckCheck />} label="Decisions this month" value={decidedThisMonth} hint="Approvals, returns and decisions you recorded" />
        </TileRow>
      )}

      {initiator && (
        <div className="home-grid">
          <section className="card" aria-labelledby="h-funnel">
            <div className="card-head">
              <h2 id="h-funnel">From submission to disbursement</h2>
              <span className="small muted">{PERIOD_LABEL[period]}</span>
            </div>
            <div className="home-funnel">
              {funnel.map((f) => (
                <div key={f.k} className="frow">
                  <span>{f.k}</span>
                  <span className="fbar">
                    <i className={f.hi ? "hi" : undefined} style={{ width: `${(f.n / funnelMax) * 100}%` }}>
                      {f.n > 0 && <b>{f.n}</b>}
                    </i>
                  </span>
                  {f.n === 0 && <span className="small muted">0</span>}
                </div>
              ))}
            </div>
            <p className="small muted" style={{ margin: 0 }}>Requests submitted, finally approved and disbursed in this period.</p>
          </section>
          <section className="card" aria-labelledby="h-where">
            <div className="card-head">
              <h2 id="h-where">Where your requests are</h2>
              <Link className="small" href="/requests">
                View all
              </Link>
            </div>
            {pipeline.length ? (
              <ul className="stage-list">
                {pipeline.map((s) => (
                  <li key={s.stage}>
                    <span>{STAGE_LABELS[s.stage as Stage] ?? s.stage}</span>
                    {s.overdue > 0 && <span className="badge badge-red">{s.overdue} overdue</span>}
                    <b className="tnum">{s.n}</b>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No open requests. Requests you start appear here until they finish.</p>
            )}
          </section>
        </div>
      )}

      {initiator && times.length > 0 && (
        <section className="card" aria-labelledby="h-times" style={{ marginBottom: "var(--space-6)" }}>
          <div className="card-head">
            <h2 id="h-times">Average time at each stage</h2>
            <span className="legend small">
              <span><i className="ok" />Within service time</span>
              <span><i className="over" />Over service time</span>
            </span>
          </div>
          <ul className="times">
            {times.map((t) => {
              const over = t.targetHours !== null && t.avgHours > t.targetHours;
              return (
                <li key={t.stage}>
                  <span className="tl">{STAGE_LABELS[t.stage as Stage] ?? t.stage}</span>
                  <span className="tb">
                    <i className={over ? "over" : "ok"} style={{ width: `${Math.max(1.5, (t.avgHours / timeMax) * 100)}%` }} />
                    {t.targetHours !== null && <b className="target" style={{ left: `${Math.min(100, (t.targetHours / timeMax) * 100)}%` }} title={`Service target ${hrs(t.targetHours)}`} />}
                  </span>
                  <span className={`tv tnum${over ? " over" : ""}`}>{hrs(t.avgHours)}</span>
                  <span className="tt small muted">{t.targetHours !== null ? `target ${hrs(t.targetHours)}` : "no target"}</span>
                </li>
              );
            })}
          </ul>
          <p className="small muted" style={{ margin: 0 }}>Stage steps on your requests completed {PERIOD_LABEL[period].toLowerCase()}; compared with the service target set for each stage.</p>
        </section>
      )}

      {initiator && returned.length > 0 && (
        <section aria-labelledby="h-ret" style={{ marginBottom: "var(--space-6)" }}>
          <h2 id="h-ret">Returned for correction</h2>
          <ul className="home-list">
            {returned.map((r) => (
              <li key={r.id}>
                <Link href={`/requests/${r.id}${r.task_id ? `?task=${r.task_id}` : ""}`} className="home-row">
                  <span className="home-main">
                    <strong>{r.customer_name ?? r.ref}</strong>
                    <span className="small muted">
                      {r.ref} · {r.product_label ?? "WakeelBoost"} · returned {formatLagos(r.updated_at)}
                    </span>
                  </span>
                  <ArrowRight className="icon" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {initiator && (
        <section aria-labelledby="h-drafts" style={{ marginBottom: "var(--space-6)" }}>
          <div className="section-head">
            <h2 id="h-drafts">Resume a draft</h2>
            {drafts.length > 0 && <span className="count">{drafts.length}</span>}
          </div>
          {drafts.length ? (
            <ul className="draft-grid draft-grid-actions">
              {drafts.slice(0, 6).map((d) => (
                <li key={d.id} className="draft-card">
                  <Avatar name={d.customer_name || "Draft"} size={34} />
                  <Link href={`/requests/${d.id}/edit`} className="who card-link">
                    <b>{d.customer_name || "Customer not entered yet"}</b>
                    <span className="sub">
                      <span className="mono">{d.ref}</span> · {d.product_label ?? "WakeelBoost"}
                    </span>
                    <span className="sub">
                      {d.requested_amount_kobo ? <span data-private="">{formatKobo(d.requested_amount_kobo)} · </span> : null}last saved {formatLagos(d.updated_at)}
                    </span>
                  </Link>
                  <span className="go">
                    <DeleteDraft id={d.id} label={d.ref} />
                    <Link className="btn btn-sm" href={`/requests/${d.id}/edit`}>
                      Continue <ArrowRight className="icon" aria-hidden="true" />
                    </Link>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {drafts.length > 6 && (
            <p className="small" style={{ marginTop: 8 }}>
              <Link href="/requests">See all {drafts.length} drafts</Link>
            </p>
          )}
          {!drafts.length && (
            <p className="muted">No drafts. Applications you start and save appear here until you submit them.</p>
          )}
        </section>
      )}

      <p className="small muted">
        Your previous work: <Link href="/requests">View Progress</Link> · <Link href="/booked">Booked Requests</Link>
        {roles.some((r) => !isInitiatorRole(r)) && (
          <>
            {" "}
            · <Link href="/requests/approved">Requests I approved</Link>
          </>
        )}
      </p>
    </>
  );
}
