import Link from "next/link";
import { ArrowUpRight, Building2, Download, FileSpreadsheet, Inbox, RotateCcw, Rocket, ShoppingBag, Sparkles, Star, UserRound, UsersRound, Coins } from "lucide-react";
import { requireUser } from "../../_lib/auth";
import { db } from "@/server/db";
import { auditOutsideTx } from "@/server/audit";
import { attentionItems, change, MONTHS, PF_LEVEL_LABEL, PF_LEVELS, portfolio, portfolioScope, recentActivity, type PfFilter, type PfLevel } from "@/server/portfolio";

export const metadata = { title: "Portfolio" };
export const dynamic = "force-dynamic";

type SP = Record<string, string | undefined>;
const ic = { className: "icon", "aria-hidden": true } as const;
const TINTS = ["blue", "green", "violet", "red", "yellow"] as const;

/** ₦20.04bn, ₦12.5m, ₦850k — compact naira for cards; exact figures are in the Excel download. */
function cash(kobo: number): string {
  const n = Math.round(kobo) / 100;
  const a = Math.abs(n);
  if (a >= 1e9) return `₦${(n / 1e9).toFixed(2)}bn`;
  if (a >= 1e6) return `₦${(n / 1e6).toFixed(1)}m`;
  if (a >= 1e3) return `₦${(n / 1e3).toFixed(0)}k`;
  return `₦${n.toFixed(0)}`;
}
const Amt = ({ k }: { k: number }) => <span data-private="">{cash(k)}</span>;
function Delta({ cur, prev, suffix }: { cur: number; prev: number; suffix?: string }) {
  const c = change(cur, prev);
  if (c === null) return <span className="pf-delta">{suffix ? `No ${suffix} to compare` : "—"}</span>;
  return (
    <span className={`pf-delta ${c >= 0 ? "up" : "dn"}`}>
      {c >= 0 ? "▲" : "▼"} {Math.abs(c).toFixed(1)}%{suffix ? ` on ${suffix}` : ""}
    </span>
  );
}
const days = (d: Date | null, now: Date) => (d ? Math.max(0, Math.floor((now.getTime() - new Date(d).getTime()) / 86_400_000)) : null);
const initials = (s: string) =>
  s
    .split(/\s+/)
    .filter((w) => /^[A-Za-z]/.test(w))
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("") || "•";

function Curve({ values }: { values: number[] }) {
  const v = values.length > 1 ? values : [values[0] ?? 0, values[0] ?? 0];
  const W = 300, H = 64;
  const mx = Math.max(...v), mn = Math.min(...v) * 0.85;
  const pts = v.map((x, i) => [(i * W) / (v.length - 1), H - 4 - (mx === mn ? 0.5 : (x - mn) / (mx - mn)) * (H - 10)]);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
  return (
    <svg className="pf-curve" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="pf-hg" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="#ffc928" stopOpacity=".35" />
          <stop offset="1" stopColor="#ffc928" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${d} L${W} ${H} L0 ${H}Z`} fill="url(#pf-hg)" />
      <path d={d} fill="none" stroke="#ffc928" strokeWidth="2.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export default async function PortfolioPage({ searchParams }: { searchParams: Promise<SP> }) {
  const { session, ctx } = await requireUser();
  const sp = await searchParams;
  const filter: PfFilter = {};
  for (const lv of PF_LEVELS) if (sp[lv]) filter[lv] = sp[lv];
  const span = sp.span === "month" ? "month" : "year";
  const show = sp.show === "rework" || sp.show === "awaiting" ? sp.show : null;
  const scope = await portfolioScope(db, session.staffId);
  const p = await portfolio(db, scope, filter, ctx.now);
  const [attention, activity, list, queue] = await Promise.all([
    attentionItems(db, p, "ALL", 3),
    recentActivity(db, p, 6),
    show ? attentionItems(db, p, show === "rework" ? "REWORK" : "AWAITING", 50) : Promise.resolve([]),
    db.query<{ n: string }>("SELECT count(*)::text AS n FROM tasks WHERE status = 'OPEN' AND assignee_id = $1", [session.staffId]),
  ]);
  await auditOutsideTx(ctx, { action: "REPORT_VIEW", details: { report: "PORTFOLIO", filter, facilities: p.facts.length } });

  const qs = (over: SP) => {
    const u = new URLSearchParams(Object.entries({ ...filter, span: span === "month" ? "month" : undefined, show: show ?? undefined, ...over }).filter(([, v]) => v) as [string, string][]);
    const s = u.toString();
    return `/portfolio${s ? `?${s}` : ""}`;
  };
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Africa/Lagos" }).format(ctx.now));
  const greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const first = (session.fullName ?? "").split(/\s+/)[0];
  const crumbs: { label: string; href: string }[] = [{ label: scope.kind === "ALL" ? "Whole bank" : "My portfolio", href: "/portfolio" }];
  const acc: PfFilter = {};
  for (const lv of PF_LEVELS)
    if (filter[lv]) {
      acc[lv] = filter[lv];
      crumbs.push({ label: filter[lv]!, href: `/portfolio?${new URLSearchParams(acc as Record<string, string>).toString()}` });
    }

  const yr = span === "year";
  const amount = yr ? p.ytdKobo : p.monthKobo;
  const target = yr ? p.targetYearKobo : p.targetMonthKobo;
  const achieved = target ? (amount / target) * 100 : null;
  const monthName = MONTHS[p.monthIndex];
  const prevName = p.monthIndex > 0 ? MONTHS[p.monthIndex - 1] : null;
  const levelLabel = p.level ? PF_LEVEL_LABEL[p.level as PfLevel].many : null;
  const exportHref = `/api/reports/portfolio?${new URLSearchParams(filter as Record<string, string>).toString()}`;
  const rising = p.groups.length > 1 ? [...p.groups].sort((a, b) => b.monthKobo - b.prevMonthKobo - (a.monthKobo - a.prevMonthKobo))[0] : null;
  const fastest = rising && rising.monthKobo > rising.prevMonthKobo ? rising : null;

  return (
    <div className="pf">
      <header className="pf-top">
        <span className="pf-av" aria-hidden="true">{initials(session.fullName ?? "")}</span>
        <div className="pf-hi">
          <h1>
            {greet}
            {first ? `, ${first}` : ""}
          </h1>
          <nav className="pf-crumbs" aria-label="Where you are">
            {crumbs.map((c, i) => (
              <span key={c.href}>
                {i > 0 && <span aria-hidden="true"> › </span>}
                {i === crumbs.length - 1 ? <b>{c.label}</b> : <Link href={c.href}>{c.label}</Link>}
              </span>
            ))}
          </nav>
        </div>
        <a className="btn" href={exportHref}>
          <FileSpreadsheet {...ic} /> Excel
        </a>
      </header>

      <div className="pf-grid">
        <div className="pf-col">
          <section className="pf-hero" aria-label="Disbursed">
            <div className="pf-htop">
              <span>{yr ? `Disbursed in ${p.year}` : `Disbursed in ${monthName}`}</span>
              <span className="pf-tog" role="group" aria-label="Period">
                <Link href={qs({ span: undefined })} aria-current={yr ? "true" : undefined}>
                  Year
                </Link>
                <Link href={qs({ span: "month" })} aria-current={!yr ? "true" : undefined}>
                  Month
                </Link>
              </span>
            </div>
            <div className="pf-amt">
              <Amt k={amount} />
            </div>
            <span className="pf-chip">
              {prevName ? (
                <>
                  <Delta cur={p.monthKobo} prev={p.prevMonthKobo} /> {yr ? <>· <Amt k={p.monthKobo} /> in {monthName}</> : <>on {prevName}</>}
                </>
              ) : (
                <>
                  <Amt k={p.monthKobo} /> in {monthName}
                </>
              )}
            </span>
            <Curve values={p.disbursedByMonth} />
            <div className="pf-prog">
              {achieved !== null ? (
                <>
                  <div className="pf-track">
                    <i style={{ width: `${Math.min(achieved, 100)}%` }} />
                  </div>
                  <div className="pf-pr">
                    <span>
                      <b>{achieved.toFixed(1)}%</b> of {yr ? "the year's" : `${monthName}'s`} target
                    </span>
                    <span>
                      Target <Amt k={target!} />
                    </span>
                  </div>
                </>
              ) : (
                <div className="pf-pr">
                  <span>No approved disbursement target for {yr ? p.year : monthName} in this view.</span>
                  <Link href="/performance">Targets</Link>
                </div>
              )}
            </div>
            <div className="pf-hsplit">
              <div>
                <span>Conversion</span>
                <b>{p.conversionPct === null ? "—" : `${p.conversionPct.toFixed(1)}%`}</b>
                <small>
                  {p.disbursedYtd} of {p.submittedYtd} submitted
                </small>
              </div>
              <div>
                <span>Approved, not yet disbursed</span>
                <b>
                  <Amt k={p.awaiting.kobo} />
                </b>
                <small>
                  {p.awaiting.count} {p.awaiting.count === 1 ? "facility" : "facilities"}
                </small>
              </div>
            </div>
          </section>

          <nav className="pf-qa" aria-label="Shortcuts">
            <Link href="/queue">
              {Number(queue.rows[0].n) > 0 && <span className="pf-badge">{queue.rows[0].n}</span>}
              <span className="pf-g t-blue">
                <Inbox {...ic} />
              </span>
              My queue
            </Link>
            <Link href={qs({ show: "rework" })}>
              {p.rework.count > 0 && <span className="pf-badge">{p.rework.count}</span>}
              <span className="pf-g t-red">
                <RotateCcw {...ic} />
              </span>
              Rework
            </Link>
            <Link href={qs({ show: "awaiting" })}>
              {p.awaiting.count > 0 && <span className="pf-badge">{p.awaiting.count}</span>}
              <span className="pf-g t-green">
                <ArrowUpRight {...ic} />
              </span>
              To disburse
            </Link>
            <a href={exportHref}>
              <span className="pf-g t-violet">
                <Download {...ic} />
              </span>
              Report
            </a>
          </nav>

          {show ? (
            <section aria-label={show === "rework" ? "In rework" : "Awaiting disbursement"}>
              <div className="pf-hd">
                <h2>{show === "rework" ? "Back for corrections" : "Approved, waiting to be disbursed"}</h2>
                <Link href={qs({ show: undefined })}>Close</Link>
              </div>
              {list.length === 0 ? (
                <p className="pf-card muted">Nothing here right now.</p>
              ) : (
                <ul className="pf-list pf-card">
                  {list.map((x) => (
                    <li key={x.id}>
                      <Link href={`/requests/${x.id}`}>
                        <span className={`pf-dot ${x.kind === "REWORK" ? "t-red" : "t-green"}`}>{initials(x.customer)}</span>
                        <span className="pf-li-main">
                          <b>{x.customer}</b>
                          <small>
                            {x.product} · {x.officer}
                            {x.holder ? ` · with ${x.holder}` : ""}
                          </small>
                        </span>
                        <span className="pf-li-v">
                          <Amt k={x.valueKobo} />
                          <small>{days(x.since, ctx.now) !== null ? `${days(x.since, ctx.now)} days` : ""}</small>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : p.level ? (
            <section aria-label={levelLabel ?? undefined}>
              <div className="pf-hd">
                <h2>{levelLabel}</h2>
                <span>tap to open</span>
              </div>
              {p.groups.length === 0 ? (
                <p className="pf-card muted">No financing requests in this view yet.</p>
              ) : (
                <div className="pf-pockets">
                  {p.groups.map((g, i) => {
                    const pct = g.targetKobo ? (g.ytdKobo / g.targetKobo) * 100 : null;
                    const Icon = g.level === "officer" ? UserRound : g.level === "unitHead" ? UsersRound : Building2;
                    return (
                      <Link key={g.key} href={qs({ [g.level]: g.key, show: undefined })} className={`pf-pk t-${TINTS[i % TINTS.length]}`}>
                        <span className="pf-pk-top">
                          <span className="pf-ic">
                            <Icon {...ic} />
                          </span>
                          {prevName && <Delta cur={g.monthKobo} prev={g.prevMonthKobo} />}
                        </span>
                        <span>
                          <b className="pf-pk-name">{g.name}</b>
                          <small>
                            {g.facilities} {g.facilities === 1 ? "request" : "requests"}
                          </small>
                        </span>
                        <span>
                          <span className="pf-pk-v">
                            <Amt k={g.ytdKobo} />
                          </span>
                          {pct !== null ? (
                            <>
                              <span className="pf-bar">
                                <i style={{ width: `${Math.min(pct, 100)}%` }} />
                              </span>
                              <span className="pf-meta">
                                <span>{pct.toFixed(0)}% of target</span>
                                <Amt k={g.targetKobo!} />
                              </span>
                            </>
                          ) : (
                            <span className="pf-meta">
                              <span>disbursed in {p.year} · no target set</span>
                            </span>
                          )}
                        </span>
                      </Link>
                    );
                  })}
                </div>
              )}
            </section>
          ) : (
            <section aria-label="Facilities">
              <div className="pf-hd">
                <h2>Facilities</h2>
                <span>{p.facts.length}</span>
              </div>
              <ul className="pf-list pf-card">
                {[...p.facts]
                  .sort((a, b) => (b.disbursedKobo || b.approvedKobo || b.requestedKobo) - (a.disbursedKobo || a.approvedKobo || a.requestedKobo))
                  .slice(0, 30)
                  .map((f) => (
                    <li key={f.id}>
                      <Link href={`/requests/${f.id}`}>
                        <span className={`pf-dot ${f.disbursed ? "t-green" : f.declined ? "t-red" : "t-blue"}`}>{initials(f.product)}</span>
                        <span className="pf-li-main">
                          <b>{f.ref}</b>
                          <small>
                            {f.product} · {f.status}
                          </small>
                        </span>
                        <span className="pf-li-v">
                          <Amt k={f.disbursedKobo || f.approvedKobo || f.requestedKobo} />
                          <small>{f.disbursed ? "disbursed" : f.approved ? "approved" : "requested"}</small>
                        </span>
                      </Link>
                    </li>
                  ))}
              </ul>
            </section>
          )}

          <section aria-label="Quick insights">
            <div className="pf-hd">
              <h2>Quick insights</h2>
            </div>
            <div className="pf-ins">
              <div className="pf-in t-yellow">
                <span className="pf-g">
                  <Star {...ic} />
                </span>
                <span>Best month</span>
                <b>{p.bestMonth ? MONTHS[p.bestMonth.index] : "—"}</b>
                <small>{p.bestMonth ? <><Amt k={p.bestMonth.kobo} /> disbursed</> : "Nothing disbursed yet"}</small>
              </div>
              <div className="pf-in t-violet">
                <span className="pf-g">
                  <ShoppingBag {...ic} />
                </span>
                <span>Top product</span>
                <b>{p.topProduct?.name ?? "—"}</b>
                <small>{p.topProduct ? <><Amt k={p.topProduct.kobo} /> this year</> : "Nothing disbursed yet"}</small>
              </div>
              <div className="pf-in t-green">
                <span className="pf-g">
                  <Coins {...ic} />
                </span>
                <span>Average facility</span>
                <b>{p.averageFacilityKobo ? <Amt k={p.averageFacilityKobo} /> : "—"}</b>
                <small>{p.disbursedYtd} disbursed this year</small>
              </div>
              <div className="pf-in t-blue">
                <span className="pf-g">{fastest ? <Rocket {...ic} /> : <Sparkles {...ic} />}</span>
                <span>{fastest ? "Biggest rise this month" : "Approved this year"}</span>
                <b>{fastest ? fastest.name : <Amt k={p.approvedYtdKobo} />}</b>
                <small>{fastest ? <><Amt k={Math.max(0, fastest.monthKobo - fastest.prevMonthKobo)} /> more than {prevName}</> : "final approvals"}</small>
              </div>
            </div>
          </section>
        </div>

        <div className="pf-col">
          <section className="pf-card pf-need" aria-label="Needs your attention">
            <div className="pf-need-top">
              <h2>Needs your attention</h2>
              <b>
                <Amt k={p.rework.kobo + p.awaiting.kobo} />
              </b>
            </div>
            <p>
              {p.rework.count} back for corrections, {p.awaiting.count} approved and waiting to be disbursed.
              {attention.length ? " The biggest:" : ""}
            </p>
            {attention.length > 0 && (
              <ul className="pf-needl">
                {attention.map((x) => (
                  <li key={x.id}>
                    <Link href={`/requests/${x.id}`}>
                      <span className={`pf-dot ${x.kind === "REWORK" ? "t-red" : "t-green"}`}>{initials(x.customer)}</span>
                      <span className="pf-li-main">
                        <b>{x.customer}</b>
                        <small>
                          {x.kind === "REWORK" ? "In rework" : "Awaiting disbursement"} · {x.holder ?? x.officer}
                        </small>
                      </span>
                      <span className="pf-li-v">
                        <Amt k={x.valueKobo} />
                        {days(x.since, ctx.now) !== null && <small className="dn">{days(x.since, ctx.now)} days</small>}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {p.rework.count + p.awaiting.count > 0 && (
              <Link className="btn btn-primary" href={qs({ show: p.rework.count ? "rework" : "awaiting" })}>
                View all {p.rework.count + p.awaiting.count}
              </Link>
            )}
          </section>

          <section className="pf-card" aria-label="Recent activity">
            <div className="pf-hd" style={{ margin: 0 }}>
              <h2>Recent activity</h2>
            </div>
            {activity.length === 0 ? (
              <p className="muted">No approvals, disbursements or returns yet.</p>
            ) : (
              <ul className="pf-feed">
                {activity.map((e, i) => (
                  <li key={`${e.id}-${e.kind}-${i}`}>
                    <Link href={`/requests/${e.id}`}>
                      <span className={`pf-fav t-${TINTS[e.customer.length % TINTS.length]}`}>
                        {initials(e.customer)}
                        <em className={e.kind === "DISBURSED" ? "k-d" : e.kind === "APPROVED" ? "k-a" : "k-r"} aria-hidden="true">
                          {e.kind === "DISBURSED" ? "↓" : e.kind === "APPROVED" ? "✓" : "↺"}
                        </em>
                      </span>
                      <span className="pf-li-main">
                        <b>{e.customer}</b>
                        <small>
                          {e.kind === "DISBURSED" ? "Disbursed" : e.kind === "APPROVED" ? "Approved" : "Returned for rework"} · {e.officer}
                        </small>
                      </span>
                      <span className={`pf-li-v${e.kind === "DISBURSED" ? " up" : ""}`}>
                        {e.kind === "DISBURSED" ? "+" : ""}
                        <Amt k={e.valueKobo} />
                        <small>{new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" }).format(e.at)}</small>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
      <p className="pf-foot muted">
        Disbursed means a recorded disbursement. Every figure comes from the same facts as the performance report and the Excel download.{" "}
        <Link href="/reports/performance">Detailed report</Link>
      </p>
    </div>
  );
}
