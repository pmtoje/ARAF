import Link from "next/link";
import { redirect } from "next/navigation";
import { requireUser } from "../../_lib/auth";
import { db } from "@/server/db";
import { bookedRequests, repaymentPrompts } from "@/server/domain/views";
import { PageHeader } from "@/components/PageHeader";
import { INITIATOR_ROLES } from "@/server/domain/roles";
import { formatKobo } from "@/server/money";
import { Avatar, StatTile, TileRow } from "@/components/ui/Tiles";
import { BadgeCheck, CalendarClock, ChevronRight, Landmark, Store } from "lucide-react";
import { addDaysToDateString, formatDateOnly, lagosDate } from "@/server/time";

export const metadata = { title: "Booked Requests" };

export default async function Booked({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { session, roles } = await requireUser();
  const sp = await searchParams;
  const isReporter = roles.includes("SUPER_ADMIN") || roles.includes("REPORTING_ADMIN");
  const isInitiator = INITIATOR_ROLES.some((r) => roles.includes(r));
  if (!isReporter && !isInitiator) redirect("/forbidden");
  const showAll = isReporter && !INITIATOR_ROLES.includes(session.activeRole as never);
  const all = await bookedRequests(db, { initiatorId: showAll ? null : session.staffId });
  const q = (sp.q ?? "").toLowerCase().trim();
  const rows = all.filter(
    (r) =>
      (!q || r.ref.toLowerCase().includes(q) || String(r.customer_name ?? "").toLowerCase().includes(q) || String(r.transaction_ref).toLowerCase().includes(q)) &&
      (!sp.status || (sp.status === "CLOSED" ? r.status === "CLOSED" : r.status !== "CLOSED")) &&
      (!sp.vendor || (sp.vendor === "pending" ? !r.vendor_confirmed_at : !!r.vendor_confirmed_at)) &&
      (!sp.from || String(r.disbursed_on instanceof Date ? r.disbursed_on.toISOString() : r.disbursed_on).slice(0, 10) >= sp.from) &&
      (!sp.to || String(r.disbursed_on instanceof Date ? r.disbursed_on.toISOString() : r.disbursed_on).slice(0, 10) <= sp.to),
  );
  const totalDisbursed = rows.reduce((s, r) => s + Number(r.disbursed_kobo), 0);
  const pendingVendor = rows.filter((r) => r.status !== "CLOSED" && !r.vendor_confirmed_at).length;
  const filtered = rows.length !== all.length;
  const today = lagosDate(new Date());
  const prompts = showAll ? [] : await repaymentPrompts(db, session.staffId, today, addDaysToDateString(today, 14));
  return (
    <>
      <PageHeader eyebrow={showAll ? "Reporting" : "Work"} title="Booked Requests" intro={showAll ? "All successful disbursements (reporting view)." : "Successful disbursements on requests you initiated, with repayment dates."} />
      <form className="filters" method="get" role="search" aria-label="Filter booked requests">
        <div className="field"><label htmlFor="bq">Search</label><input id="bq" name="q" type="search" defaultValue={sp.q ?? ""} placeholder="Request, customer or reference" /></div>
        <div className="field"><label htmlFor="bs">Status</label><select id="bs" name="status" defaultValue={sp.status ?? ""}><option value="">Any</option><option value="BOOKED">Booked (not closed)</option><option value="CLOSED">Closed</option></select></div>
        <div className="field"><label htmlFor="bv">Vendor confirmation</label><select id="bv" name="vendor" defaultValue={sp.vendor ?? ""}><option value="">Any</option><option value="pending">Pending</option><option value="confirmed">Confirmed</option></select></div>
        <div className="field"><label htmlFor="bf">Booked from</label><input id="bf" name="from" type="date" defaultValue={sp.from ?? ""} /></div>
        <div className="field"><label htmlFor="bt">Booked to</label><input id="bt" name="to" type="date" defaultValue={sp.to ?? ""} /></div>
        <button className="btn">Apply</button>
        {filtered && <Link className="btn btn-ghost" href="/booked">Clear</Link>}
      </form>
      <TileRow label="Booking figures">
        <StatTile tone="blue" icon={<Landmark />} label={`Bookings${filtered ? " (filtered)" : ""}`} value={rows.length} hint={`${rows.filter((r) => r.status === "CLOSED").length} closed`} />
        <StatTile tone="green" icon={<BadgeCheck />} label="Disbursed" value={formatKobo(totalDisbursed)} hint="Recorded postings" privateValue />
        <StatTile tone="yellow" icon={<Store />} label="Vendor confirmation pending" value={pendingVendor} hint={pendingVendor ? "Follow up with the vendor" : "All confirmed"} href={pendingVendor ? "/booked?vendor=pending" : undefined} />
        {!showAll && <StatTile tone="violet" icon={<CalendarClock />} label="Repayments due in 14 days" value={prompts.length} hint={prompts.length ? formatKobo(prompts.reduce((t, p) => t + Number(p.amount_kobo), 0)) : "Nothing due soon"} privateValue />}
      </TileRow>
      {prompts.length > 0 && (
        <section aria-labelledby="h-due">
          <div className="section-head">
            <h2 id="h-due">Repayments due in the next 14 days</h2>
            <span className="count">{prompts.length}</span>
          </div>
          <ul className="due-list">
            {prompts.map((p, i) => (
              <li key={i}>
                <span className="due-date" aria-hidden="true">
                  <b>{formatDateOnly(p.due_date).split(" ")[0]}</b>
                  <small>{formatDateOnly(p.due_date).split(" ").slice(1, 2).join(" ")}</small>
                </span>
                <span className="who">
                  <Link className="card-link" href={`/requests/${p.id}`}>
                    <b>{p.customer_name}</b>
                  </Link>
                  <span className="sub">
                    <span className="mono">{p.ref}</span> · instalment {p.seq} · due {formatDateOnly(p.due_date)}
                  </span>
                </span>
                <span className="amount" data-private="">{formatKobo(p.amount_kobo)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {rows.length === 0 && <p className="qempty">{filtered ? "No bookings match these filters." : "No disbursements yet."}</p>}
      {/* Bookings grouped by what they need: vendor confirmation first, then active facilities, then closed ones. */}
      {(
        [
          { key: "vendor", title: "Waiting for vendor confirmation", tone: "yellow", list: rows.filter((r) => r.status !== "CLOSED" && !r.vendor_confirmed_at), fold: false },
          { key: "active", title: "Active, repaying", tone: "green", list: rows.filter((r) => r.status !== "CLOSED" && !!r.vendor_confirmed_at), fold: false },
          { key: "closed", title: "Closed", tone: "neutral", list: rows.filter((r) => r.status === "CLOSED"), fold: true },
        ] as const
      )
        .filter((g) => g.list.length > 0)
        .map((g) => {
          const total = g.list.reduce((t, r) => t + Number(r.disbursed_kobo), 0);
          const cards = (
            <ul className="item-list">
              {g.list.map((r) => {
                const sched = (r.schedule ?? []) as { seq: number; due: string; amount: string }[];
                const next = sched.find((x) => x.due >= today) ?? null;
                const parts = next ? formatDateOnly(next.due).split(" ") : [];
                return (
                  <li key={r.id}>
                    <Link className="booking-card" href={`/requests/${r.id}`}>
                      <Avatar name={r.customer_name} />
                      <span className="who">
                        <b>{r.customer_name}</b>
                        <span className="sub">
                          <span className="mono">{r.ref}</span> · booked {formatDateOnly(r.disbursed_on)}
                          {showAll ? ` · ${r.owner_name}` : ""}
                        </span>
                        <span className="sub" title={`Transaction reference ${r.transaction_ref}`}>
                          Ref <span className="mono">{r.transaction_ref}</span>
                        </span>
                      </span>
                      <span className="amount" data-private="">
                        {formatKobo(r.disbursed_kobo)}
                        <small>disbursed of {formatKobo(r.approved_amount_kobo)} approved</small>
                      </span>
                      <span className="next-pay">
                        {next ? (
                          <>
                            <span className="due-date" aria-hidden="true">
                              <b>{parts[0]}</b>
                              <small>{parts[1]}</small>
                            </span>
                            <span className="np-text">
                              <span className="sub">Next repayment · {next.seq} of {sched.length}</span>
                              <b data-private="">{formatKobo(next.amount)}</b>
                            </span>
                          </>
                        ) : (
                          <span className="sub">{sched.length ? "No upcoming repayment" : "No schedule recorded"}</span>
                        )}
                      </span>
                      <ChevronRight className="icon chev" aria-hidden="true" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          );
          const head = (
            <span className="group-head">
              <span className={`pill pill-${g.tone}`}>{g.list.length}</span>
              <b>{g.title}</b>
              <span className="count" data-private="">{formatKobo(total)}</span>
            </span>
          );
          return g.fold ? (
            <details key={g.key} className="booking-group">
              <summary>{head}</summary>
              {cards}
            </details>
          ) : (
            <section key={g.key} className="booking-group" aria-label={g.title}>
              <h2 className="section-title">{head}</h2>
              {cards}
            </section>
          );
        })}
    </>
  );
}
