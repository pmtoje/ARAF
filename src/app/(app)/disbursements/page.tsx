import Link from "next/link";
import { ArrowRight, BadgeCheck, Download, ShieldCheck, Timer } from "lucide-react";
import { formatKobo } from "@/server/money";
import { StatTile, TileRow } from "@/components/ui/Tiles";
import { requireRole } from "../../_lib/auth";
import { db } from "@/server/db";
import { cadOverview, type CadRow } from "@/server/domain/cad";
import { BULK_PACKAGE_LIMIT } from "@/server/domain/document-centre";
import { bankHolidays, cutoffLabel, cutoffTime, processingDay } from "@/server/domain/cutoff";
import { CutoffForm } from "./CutoffForm";
import { STAGE_LABELS, type Stage } from "@/server/domain/stages";
import { formatDuration, formatLagos, fromLagos, lagosDate, lagosParts } from "@/server/time";
import { Money } from "@/components/Money";
import { PageHeader } from "@/components/PageHeader";

export const metadata = { title: "Disbursements" };

const TABS = [
  ["ready", "Ready for disbursement"],
  ["checking", "Awaiting verification"],
  ["processing", "Processing (uncertain)"],
  ["held", "Held"],
  ["failed", "Failed attempts"],
  ["done", "Successfully disbursed"],
] as const;
type Tab = (typeof TABS)[number][0];

const BULK_URL = "/api/disbursements/documents";

/**
 * Bulk document download: tick facilities and download their documents as one ZIP (a folder per facility), or take
 * the whole tab at once. The server checks the role and each facility's access, and audits every facility.
 */
function BulkDownload({ ids, children }: { ids: string[]; children: React.ReactNode }) {
  const all = ids.slice(0, BULK_PACKAGE_LIMIT);
  return (
    <form method="get" action={BULK_URL} className="bulk-docs">
      <div className="bulk-bar">
        <span className="small muted">Documents: tick facilities to download them as one ZIP, a folder per facility (up to {BULK_PACKAGE_LIMIT} at a time).</span>
        <span className="bulk-actions">
          <button type="submit" className="btn btn-sm">
            <Download className="icon" aria-hidden="true" /> Download selected
          </button>
          <a className="btn btn-sm btn-primary" href={`${BULK_URL}?${all.map((id) => `ids=${id}`).join("&")}`} download>
            <Download className="icon" aria-hidden="true" /> {ids.length > BULK_PACKAGE_LIMIT ? `Download first ${BULK_PACKAGE_LIMIT} in this tab` : `Download all ${ids.length} in this tab`}
          </a>
        </span>
      </div>
      {children}
    </form>
  );
}

function Pick({ id, label }: { id: string; label: string }) {
  return (
    <label className="bulk-pick">
      <input type="checkbox" name="ids" value={id} />
      <span className="sr-only">Include documents for {label}</span>
    </label>
  );
}

function DocsLink({ id, label }: { id: string; label: string }) {
  return (
    <a className="bulk-one" href={`/api/requests/${id}/documents`} download title={`Download documents for ${label}`}>
      <Download className="icon" aria-hidden="true" />
      <span className="sr-only">Download documents for {label}</span>
    </a>
  );
}

function Rows({ rows, now, cutoff, holidays = [] }: { rows: CadRow[]; now: number; cutoff?: string; holidays?: string[] }) {
  if (!rows.length) return <p className="muted">Nothing here.</p>;
  return (
    <BulkDownload ids={rows.map((r) => r.application_id)}>
      <ul className="home-list">
        {rows.map((r) => (
          <li key={r.application_id} className="bulk-li">
            <Pick id={r.application_id} label={r.customer_name ?? r.ref} />
            <Link className="home-row" href={`/requests/${r.application_id}${r.mine && r.task_id ? `?task=${r.task_id}` : ""}`}>
            <span className="home-main">
              <strong>{r.customer_name ?? r.ref}</strong>
              <span className="small muted">
                {r.ref} · {r.product_label ?? "WakeelBoost"} · {STAGE_LABELS[r.stage as Stage]} · {r.assignee_name ?? "unassigned"}
                {r.assigned_at ? ` · waiting ${formatDuration(now - new Date(r.assigned_at).getTime())}` : ""}
                {r.hold_reason ? ` · held: ${r.hold_reason}` : ""}
              </span>
            </span>
            {cutoff && r.assigned_at && (() => {
              // Shown only while the facility is waiting for a later business day (after the cutoff, a weekend or a public holiday).
              const pd = processingDay(new Date(r.assigned_at), cutoff, holidays);
              if (!pd.afterCutoff || pd.date <= lagosDate(new Date(now))) return null;
              const day = new Date(`${pd.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
              return (
                <span className="badge badge-warn" title={`Ready after the ${cutoffLabel(cutoff)} cutoff, at a weekend or on a public holiday`}>
                  For {day} (after cutoff)
                </span>
              );
            })()}
            {r.mine && <span className="badge badge-blue">Yours</span>}
            <Money size="table" as="span" kobo={r.amount_kobo} />
            <ArrowRight className="icon" aria-hidden="true" />
            </Link>
            <DocsLink id={r.application_id} label={r.customer_name ?? r.ref} />
          </li>
        ))}
      </ul>
    </BulkDownload>
  );
}

/** CAD workspace. Every figure comes from records; success only from a recorded core-banking reference. */
export default async function Disbursements({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { session, roles } = await requireRole(["DISBURSEMENT_OFFICER_1", "DISBURSEMENT_OFFICER_2", "SUPER_ADMIN"]);
  const cutoff = await cutoffTime(db);
  const holidays = await bankHolidays(db);
  const sp = await searchParams;
  const tab: Tab = (TABS.find(([k]) => k === sp.tab)?.[0] ?? "ready") as Tab;
  const now = new Date();
  const l = lagosParts(now);
  const o = await cadOverview(db, session.staffId, fromLagos(l.year, l.month, 1));
  const count: Record<Tab, number> = {
    ready: o.ready.rows.length,
    checking: o.checking.rows.length,
    processing: o.processing.rows.length,
    held: o.held.rows.length,
    failed: o.failed.length,
    done: o.done.length,
  };
  return (
    <>
      <PageHeader eyebrow="CAD" title="Disbursements" intro={`ARAF records postings made in core banking; it does not move funds. A facility counts as disbursed only once its transaction reference is recorded. Cutoff: ${cutoffLabel(cutoff)} Lagos time; a facility ready after the cutoff, at a weekend or on a declared public holiday is for the next business day.`} />
      <TileRow label="Disbursement figures">
        <StatTile tone="yellow" icon={<ArrowRight />} label="Ready for disbursement" value={formatKobo(o.ready.kobo)} hint={`${o.ready.rows.length} facilit${o.ready.rows.length === 1 ? "y" : "ies"} checked by DO1, awaiting booking`} href="/disbursements?tab=ready" />
        <StatTile tone="blue" icon={<ShieldCheck />} label="Awaiting verification (DO1)" value={formatKobo(o.checking.kobo)} hint={`${o.checking.rows.length} facilit${o.checking.rows.length === 1 ? "y" : "ies"}`} href="/disbursements?tab=checking" />
        <StatTile tone="green" icon={<BadgeCheck />} label="Disbursed this month" value={formatKobo(o.month.kobo)} hint={`${o.month.n} recorded posting${o.month.n === 1 ? "" : "s"}`} href="/disbursements?tab=done" />
        <StatTile tone="violet" icon={<Timer />} label="Daily cutoff" value={cutoffLabel(cutoff)} hint="Lagos time · later items go to the next business day" />
      </TileRow>
      {roles.includes("SUPER_ADMIN") && <CutoffForm current={cutoff} />}
      {(o.held.rows.length > 0 || o.processing.rows.length > 0) && (
        <div className="alert alert-warn" role="status">
          {o.processing.rows.length > 0 && `${o.processing.rows.length} posting${o.processing.rows.length === 1 ? " has an" : "s have an"} uncertain outcome to verify. `}
          {o.held.rows.length > 0 && `${o.held.rows.length} on hold.`}
        </div>
      )}
      <nav className="tabs" aria-label="Disbursement queues">
        {TABS.map(([k, label]) => (
          <Link key={k} className="tab" href={`/disbursements?tab=${k}`} aria-current={tab === k ? "page" : undefined}>
            {label} <span className="badge">{count[k]}</span>
          </Link>
        ))}
      </nav>
      {tab === "ready" && <Rows rows={o.ready.rows} now={now.getTime()} cutoff={cutoff} holidays={holidays} />}
      {tab === "checking" && <Rows rows={o.checking.rows} now={now.getTime()} cutoff={cutoff} holidays={holidays} />}
      {tab === "processing" && <Rows rows={o.processing.rows} now={now.getTime()} />}
      {tab === "held" && <Rows rows={o.held.rows} now={now.getTime()} />}
      {tab === "failed" &&
        (o.failed.length ? (
          <ul className="home-list">
            {o.failed.map((f, i) => (
              <li key={i}>
                <Link className="home-row" href={`/requests/${f.application_id}`}>
                  <span className="home-main">
                    <strong>{f.customer_name ?? f.ref}</strong>
                    <span className="small muted">
                      {f.ref} · {formatLagos(f.recorded_at)} · {f.note}
                    </span>
                  </span>
                  <span className={`badge ${f.outcome === "UNCERTAIN" && !f.resolution ? "badge-red" : "badge-warn"}`}>
                    {f.outcome === "FAILED" ? "Failed" : f.resolution === "POSTED" ? "Verified posted" : f.resolution ? "Verified not posted" : "Uncertain"}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No failed or uncertain postings this month.</p>
        ))}
      {tab === "done" &&
        (o.done.length ? (
          <BulkDownload ids={o.done.map((d) => d.application_id)}>
          <div className="table-wrap">
            <table className="data responsive">
              <thead>
                <tr>
                  <th>
                    <span className="sr-only">Select</span>
                  </th>
                  <th>Customer</th>
                  <th className="num">Amount</th>
                  <th>Reference</th>
                  <th>Value date</th>
                  <th>Recorded by</th>
                  <th>
                    <span className="sr-only">Documents</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {o.done.map((d) => (
                  <tr key={d.application_id}>
                    <td data-label="Select">
                      <Pick id={d.application_id} label={d.customer_name ?? d.ref} />
                    </td>
                    <td data-label="Customer">
                      <Link href={`/disbursements/${d.application_id}`}>{d.customer_name ?? d.ref}</Link>
                      <div className="small muted">{d.ref}</div>
                    </td>
                    <td className="num" data-label="Amount">
                      <Money size="table" as="span" kobo={d.amount_kobo} />
                    </td>
                    <td data-label="Reference" className="tnum">
                      {d.transaction_ref}
                    </td>
                    <td data-label="Value date">{d.disbursed_on}</td>
                    <td data-label="Recorded by">
                      {d.recorded_by_name}
                      <div className="small muted">{formatLagos(d.recorded_at)}</div>
                    </td>
                    <td data-label="Documents">
                      <DocsLink id={d.application_id} label={d.customer_name ?? d.ref} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </BulkDownload>
        ) : (
          <p className="muted">No disbursements recorded yet.</p>
        ))}
      {o.correction.length > 0 && (
        <p className="small muted" style={{ marginTop: "var(--space-4)" }}>
          {o.correction.length} facilit
          {o.correction.length === 1 ? "y is" : "ies are"} back with Credit Officer 3 for correction.
        </p>
      )}
    </>
  );
}
