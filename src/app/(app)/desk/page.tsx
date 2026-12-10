import Link from "next/link";
import { redirect } from "next/navigation";
import { requireUser } from "../../_lib/auth";
import { db } from "@/server/db";
import { formatKobo } from "@/server/money";
import { lagosParts } from "@/server/time";
import { cutoffStatus, do1Desk, do2Desk, pdoDesk, type DeskCard, type PdoCard } from "@/server/desk";
import { invoiceMethod } from "@/server/domain/pdo-desk";
import { CrmsButton, DeskDecision, InvoiceForm, RemindRmButton } from "./Forms";

export const metadata = { title: "My desk" };
export const dynamic = "force-dynamic";

const DESK_ROLES = ["DISBURSEMENT_OFFICER_1", "DISBURSEMENT_OFFICER_2", "PRE_DISBURSEMENT_OFFICER"] as const;
type DeskRole = (typeof DESK_ROLES)[number];
const ROLE_TITLE: Record<DeskRole, string> = { DISBURSEMENT_OFFICER_1: "Disbursement Officer 1", DISBURSEMENT_OFFICER_2: "Disbursement Officer 2", PRE_DISBURSEMENT_OFFICER: "Pre-disbursement Officer" };
const naira = (k: number) => formatKobo(k).replace(/\.00$/, "");
const tone = (t: string) => `dk-chip dk-${t}`;
const av = (i: number) => `dk-av dk-a${i % 4}`;
const greeting = (now: Date) => {
  const h = lagosParts(now).hour;
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
};

function Card({ c, i, href, current, action }: { c: DeskCard; i: number; href: string; current?: boolean; action?: React.ReactNode }) {
  const inner = (
    <>
      <span className={av(i)} aria-hidden="true">{c.initials}</span>
      <span className="dk-who">
        <strong>{c.customer}</strong>
        <small>
          {c.ref} · {c.progress}
        </small>
      </span>
      <span className="dk-amt">{naira(c.amountKobo)}</span>
      <span className={tone(c.tone)}>{c.timer}</span>
    </>
  );
  if (action)
    return (
      <div className="dk-card">
        <Link href={href} style={{ display: "contents", color: "inherit" }}>
          {inner}
        </Link>
        {action}
      </div>
    );
  return (
    <Link className="dk-card" href={href} aria-current={current ? "true" : undefined}>
      {inner}
    </Link>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="dk-empty">{children}</p>;
}

export default async function DeskPage({ searchParams }: { searchParams: Promise<{ as?: string; open?: string; tab?: string }> }) {
  const { session, roles } = await requireUser();
  const sp = await searchParams;
  const held = DESK_ROLES.filter((r) => roles.includes(r));
  if (!held.length) redirect("/");
  const role: DeskRole = held.includes(sp.as as DeskRole) ? (sp.as as DeskRole) : held.includes(session.activeRole as DeskRole) ? (session.activeRole as DeskRole) : held[0];
  const now = new Date();
  const first = (session.fullName ?? "").split(/\s+/)[0];
  const cut = await cutoffStatus(db, now);
  const base = (extra: Record<string, string>) => `/desk?${new URLSearchParams({ ...(held.length > 1 ? { as: role } : {}), ...extra })}`;

  const head = (
    <>
      <div className="dk-head">
        <div>
          <p className="dk-hello">
            {greeting(now)}
            {first ? `, ${first}` : ""}
          </p>
          <h1 className="dk-title">{ROLE_TITLE[role]}</h1>
        </div>
        {role !== "PRE_DISBURSEMENT_OFFICER" && <span className="dk-pill">{cut.label}</span>}
      </div>
      {held.length > 1 && (
        <nav className="dk-roles" aria-label="Desk">
          {held.map((r) => (
            <a key={r} href={`/desk?as=${r}`} aria-current={r === role ? "page" : undefined}>
              {ROLE_TITLE[r]}
            </a>
          ))}
        </nav>
      )}
    </>
  );

  if (role === "DISBURSEMENT_OFFICER_1") {
    const d = await do1Desk(db, session.staffId, now);
    const tab = sp.tab === "final" ? "final" : sp.tab === "returned" ? "returned" : "initial";
    const list = tab === "final" ? d.final : tab === "returned" ? d.returned : d.initial;
    const oldest = [...d.returned, ...d.initial][0];
    return (
      <div className="dk">
        {head}
        <div className="dk-top">
          <section className="dk-hero" aria-label="Ready for you to initiate">
            <span className="dk-hero-label">Ready for you to initiate</span>
            <span className="dk-hero-amt">{naira(d.readyKobo)}</span>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className="dk-chip dk-on">
                {d.initial.length + d.returned.length} request{d.initial.length + d.returned.length === 1 ? "" : "s"}
              </span>
              {d.overSla > 0 && <span className="dk-chip dk-red">{d.overSla} past the 1-hour SLA</span>}
            </div>
            {oldest ? (
              <Link className="dk-go" href={`/requests/${oldest.appId}`} style={{ alignSelf: "flex-start" }}>
                Start with the oldest
              </Link>
            ) : (
              <p className="dk-hero-note">Nothing waiting for you right now.</p>
            )}
          </section>
          <div className="dk-tiles">
            <div className="dk-tile dk-t-lilac"><span>Final bookings</span><strong>{d.final.length}</strong><small>Documents verified</small></div>
            <div className="dk-tile dk-t-peach"><span>Returned to you</span><strong>{d.returned.length}</strong><small>By Disbursement Officer 2</small></div>
            <div className="dk-tile dk-t-sky"><span>With Disbursement Officer 2</span><strong>{d.waiting.length}</strong><small>Initiated by you</small></div>
            <div className="dk-tile dk-t-mint"><span>Done today</span><strong>{d.today.initiated}</strong><small>{naira(d.today.initiatedKobo)} initiated</small></div>
          </div>
        </div>
        <div className="dk-body">
          <section className="dk-main" aria-labelledby="dk-q">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <h2 id="dk-q" className="dk-h2">Your queue</h2>
              <nav className="dk-tabs" aria-label="Queue">
                <a href={base({ tab: "initial" })} aria-current={tab === "initial" ? "page" : undefined}>Initial · {d.initial.length}</a>
                <a href={base({ tab: "final" })} aria-current={tab === "final" ? "page" : undefined}>Final booking · {d.final.length}</a>
                <a href={base({ tab: "returned" })} aria-current={tab === "returned" ? "page" : undefined}>Returned · {d.returned.length}</a>
              </nav>
            </div>
            {list.length ? list.map((c, i) => <Card key={c.taskId} c={c} i={i} href={`/requests/${c.appId}`} action={<Link className="dk-go" href={`/requests/${c.appId}`}>{tab === "final" ? "Initiate booking" : "Initiate"}</Link>} />) : <Empty>Nothing here.</Empty>}
            <p className="dk-sub">Oldest first. Each step has a 1-hour SLA. ARAF records the deal number; the transaction itself is done in Core Banking.</p>
          </section>
          <aside className="dk-side">
            {d.returned.slice(0, 1).map((r) => (
              <section key={r.taskId} className="dk-box dk-peachbox">
                <span className="dk-chip" style={{ alignSelf: "flex-start", background: "var(--surface)" }}>Returned by Disbursement Officer 2</span>
                <strong>
                  {r.customer} · {naira(r.amountKobo)}
                </strong>
                <p style={{ margin: 0, fontSize: 13.5 }}>“{r.reason}”</p>
                <Link className="dk-go dk-dark" href={`/requests/${r.appId}`} style={{ alignSelf: "flex-start" }}>Open and correct</Link>
              </section>
            ))}
            <section className="dk-box">
              <h2>With Disbursement Officer 2</h2>
              {d.waiting.length ? d.waiting.map((w) => (
                <div key={w.ref + w.kind} className="dk-row"><span><Link href={`/requests/${w.appId}`}><strong>{w.ref}</strong></Link> · {w.kind}</span><span className={tone(w.tone)}>{w.timer.split(" · ")[0]}</span></div>
              )) : <p className="dk-sub">Nothing waiting.</p>}
            </section>
            <section className="dk-box">
              <h2>Today</h2>
              <div className="dk-row"><span className="muted">Initiated</span><strong>{d.today.initiated} · {naira(d.today.initiatedKobo)}</strong></div>
              <div className="dk-row"><span className="muted">Approved by Disbursement Officer 2</span><strong>{d.today.approved} · {naira(d.today.approvedKobo)}</strong></div>
              <div className="dk-row"><span className="muted">Final bookings initiated</span><strong>{d.today.finals}</strong></div>
            </section>
          </aside>
        </div>
      </div>
    );
  }

  if (role === "DISBURSEMENT_OFFICER_2") {
    const d = await do2Desk(db, session.staffId, now);
    const tab = sp.tab === "final" ? "final" : "initial";
    const list = tab === "final" ? d.final : d.initial;
    return (
      <div className="dk">
        {head}
        <div className="dk-top">
          <section className="dk-hero" aria-label="Waiting for your approval">
            <span className="dk-hero-label">Waiting for your approval</span>
            <span className="dk-hero-amt">{naira(d.waitingKobo)}</span>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className="dk-chip dk-on">{d.initial.length} initial disbursement{d.initial.length === 1 ? "" : "s"}</span>
              {d.overSla > 0 && <span className="dk-chip dk-red">{d.overSla} past the 1-hour SLA</span>}
            </div>
            {d.initial[0] || d.final[0] ? (
              <Link className="dk-go" href={`/requests/${(d.initial[0] ?? d.final[0]).appId}`} style={{ alignSelf: "flex-start" }}>Review the oldest</Link>
            ) : (
              <p className="dk-hero-note">Nothing waiting for you right now.</p>
            )}
          </section>
          <div className="dk-tiles">
            <div className="dk-tile dk-t-lilac"><span>Final bookings</span><strong>{d.final.length}</strong><small>Facility books on approval</small></div>
            <div className="dk-tile dk-t-mint"><span>Approved today</span><strong>{d.today.approved}</strong><small>{naira(d.today.approvedKobo)} · {d.today.booked} booked</small></div>
            <div className="dk-tile dk-t-peach"><span>Returned today</span><strong>{d.today.returned}</strong><small>To Disbursement Officer 1</small></div>
            <div className="dk-tile dk-t-sky"><span>Average approval</span><strong>{d.today.avgMinutes === null ? "—" : `${d.today.avgMinutes}m`}</strong><small>Today, against 1 hour</small></div>
          </div>
        </div>
        <div className="dk-body">
          <section className="dk-main" aria-labelledby="dk-q">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <h2 id="dk-q" className="dk-h2">To approve</h2>
              <nav className="dk-tabs" aria-label="Queue">
                <a href={base({ tab: "initial" })} aria-current={tab === "initial" ? "page" : undefined}>Initial · {d.initial.length}</a>
                <a href={base({ tab: "final" })} aria-current={tab === "final" ? "page" : undefined}>Final booking · {d.final.length}</a>
              </nav>
            </div>
            {list.length ? list.map((c, i) => <Card key={c.taskId} c={c} i={i} href={`/requests/${c.appId}`} action={<Link className="dk-go" href={`/requests/${c.appId}`}>Review</Link>} />) : <Empty>Nothing here.</Empty>}
            <p className="dk-sub">Requests you initiated never appear here. Approving records the disbursement; returning sends it back to Disbursement Officer 1 with your reason.</p>
          </section>
          <aside className="dk-side">
            <section className="dk-box dk-cream">
              <h2>Before you approve</h2>
              <ul className="dk-checks">
                <li>✓ Deal number matches Core Banking</li>
                <li>✓ Amount equals the approved principal</li>
                <li>✓ Paid to the verified beneficiary account</li>
                <li>✓ Transaction reference and value date</li>
                <li>✓ Evidence uploaded after initiation</li>
              </ul>
            </section>
            <section className="dk-box">
              <h2>Recently approved</h2>
              {d.recent.length ? d.recent.map((r) => (
                <div key={r.ref + r.kind} className="dk-row"><span><Link href={`/requests/${r.appId}`}><strong>{r.ref}</strong></Link> · {r.kind}</span><span className="mono muted" style={{ fontSize: 12 }}>{r.transactionRef ?? ""}</span></div>
              )) : <p className="dk-sub">Nothing yet.</p>}
            </section>
          </aside>
        </div>
      </div>
    );
  }

  // Pre-disbursement Officer
  const d = await pdoDesk(db, session.staffId, now);
  const all: PdoCard[] = [...d.pre, ...d.post];
  const sel = all.find((c) => c.appId === sp.open) ?? all[0] ?? null;
  const selApp = sel ? (await db.query("SELECT * FROM applications WHERE id = $1", [sel.appId])).rows[0] : null;
  const method = sel?.stage === "PRE" && selApp ? (await invoiceMethod(db, selApp)).method : null;
  const hasCrmsEvidence = sel?.stage === "PRE" ? !!(await db.query("SELECT 1 FROM documents WHERE application_id = $1 AND category = 'CRMS_EVIDENCE' AND scan_status = 'CLEAN' AND superseded_at IS NULL", [sel.appId])).rowCount : false;
  const docsLink = (id: string) => `/requests/${id}?tab=documents`;
  return (
    <div className="dk">
      {head}
      <div className="dk-top">
        <section className="dk-hero" aria-label="Disbursements to be initiated">
          <span className="dk-hero-label">Disbursements to be initiated</span>
          <span className="dk-hero-amt">{naira(d.preKobo)}</span>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <span className="dk-chip dk-on">{d.pre.length} customer{d.pre.length === 1 ? "" : "s"}</span>
            {d.readyForDo1 > 0 && <span className="dk-chip dk-green">{d.readyForDo1} ready for Disbursement Officer 1</span>}
            {d.post.length > 0 && <span className="dk-chip" style={{ background: "var(--dk-lilac)", color: "var(--dk-lilac-ink)" }}>{d.post.length} final booking{d.post.length === 1 ? "" : "s"} to check</span>}
            {d.overSla > 0 && <span className="dk-chip dk-red">{d.overSla} past the 1-hour SLA</span>}
          </div>
          <p className="dk-hero-note">Open a customer to see what is done and what is left.</p>
        </section>
        <div className="dk-tiles">
          <div className="dk-tile dk-t-peach"><span>Vendor calls to make</span><strong>{d.tiles.calls}</strong></div>
          <div className="dk-tile dk-t-lilac"><span>RM documents outstanding</span><strong>{d.tiles.rmOutstanding}</strong></div>
          <div className="dk-tile dk-t-sky"><span>CRMS to log</span><strong>{d.tiles.crms}</strong></div>
          <div className="dk-tile dk-t-mint"><span>Sent to DO1 today</span><strong>{d.tiles.sentToday}</strong></div>
        </div>
      </div>
      <div className="dk-body">
        <section className="dk-main" aria-labelledby="dk-pre">
          <h2 id="dk-pre" className="dk-h2">Disbursements to be initiated</h2>
          {d.pre.length ? d.pre.map((c, i) => <Card key={c.taskId} c={c} i={i} href={base({ open: c.appId })} current={sel?.appId === c.appId} />) : <Empty>No signed packs waiting.</Empty>}
          <h2 className="dk-h2" style={{ marginTop: 16 }}>Final bookings to check</h2>
          {d.post.length ? d.post.map((c, i) => <Card key={c.taskId} c={c} i={i + 1} href={base({ open: c.appId })} current={sel?.appId === c.appId} />) : <Empty>Nothing to check.</Empty>}
          <p className="dk-sub">Customers appear in the first list once the RM submits the signed pack, and in the second once Disbursement Officer 2 approves the first payment. The RM provides the asset delivery form and transaction receipt: due 2 hours after disbursement, or by 9:00 am the next business day after 5:00 pm.</p>
        </section>
        <aside className="dk-side">
          {sel ? (
            <section className="dk-panel" aria-label={`Steps for ${sel.customer}`}>
              <div className="row" style={{ gap: 14, alignItems: "center" }}>
                <span className={av(all.indexOf(sel))} aria-hidden="true">{sel.initials}</span>
                <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <strong style={{ fontSize: 16 }}>{sel.customer}</strong>
                  <Link href={`/requests/${sel.appId}`} className="small muted">{sel.ref} · {sel.product}</Link>
                </div>
              </div>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
                <span className="dk-hero-amt" style={{ fontSize: 28 }}>{naira(sel.amountKobo)}</span>
                <span className={tone(sel.tone)}>{sel.timer}</span>
              </div>
              <div>
                <h3 style={{ margin: 0, fontSize: 14 }}>{sel.stage === "PRE" ? "Before Disbursement Officer 1 can start" : "Before the final booking"}</h3>
                <span className="dk-sub">{sel.progress}</span>
              </div>
              {sel.steps.map((st) => (
                <div key={st.key} className="dk-step">
                  <span className={`dk-dot ${st.done ? "is-done" : "is-todo"}`} aria-hidden="true">{st.done ? "✓" : ""}</span>
                  <div className="dk-step-body">
                    <strong>{st.label}</strong>
                    <small>{st.note}</small>
                    {!st.done && st.key === "INVOICE" && method && method !== "NOT_REQUIRED" && <InvoiceForm appId={sel.appId} needsEmail={method === "CALL_AND_EMAIL"} />}
                    {!st.done && st.key === "INSURANCE" && <Link className="dk-ghost" href={docsLink(sel.appId)} style={{ alignSelf: "flex-start" }}>Upload insurance evidence</Link>}
                    {!st.done && st.key === "CRMS" && (hasCrmsEvidence ? <CrmsButton appId={sel.appId} /> : <Link className="dk-ghost" href={docsLink(sel.appId)} style={{ alignSelf: "flex-start" }}>Upload CRMS evidence</Link>)}
                    {!st.done && (st.key === "ASSET_DELIVERY_FORM" || st.key === "TRANSACTION_RECEIPT") && (
                      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                        <Link className="dk-ghost" href={docsLink(sel.appId)}>Upload</Link>
                        <RemindRmButton appId={sel.appId} />
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div className="dk-foot">
                {sel.stage === "PRE" ? <DeskDecision taskId={sel.taskId} action="CLEAR_PACK" label="Send to Disbursement Officer 1" disabled={!sel.ready} /> : <DeskDecision taskId={sel.taskId} action="VERIFY_DOCUMENTS" label="Verified: send for final booking" disabled={!sel.ready} />}
                {sel.stage === "PRE" && <Link href={`/requests/${sel.appId}`} className="small">Return to RM</Link>}
              </div>
            </section>
          ) : (
            <Empty>Nothing waiting for you right now.</Empty>
          )}
          {sel?.stage === "PRE" && (
            <section className="dk-box dk-cream">
              <h2>Invoice confirmation</h2>
              <div className="dk-row"><span>Under ₦20m</span><strong>Call the vendor</strong></div>
              <div className="dk-row"><span>₦20m to ₦50m</span><strong>Call and email</strong></div>
              <div className="dk-row"><span>Onboarded, active and verified vendor</span><strong style={{ whiteSpace: "nowrap" }}>No call</strong></div>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
