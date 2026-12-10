import Link from "next/link";
import { redirect } from "next/navigation";
import { AlarmClock, Download, FileCheck2, FileText, FolderOpen, ListChecks } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { wakeelboostAccess, wbDocuments } from "@/server/wakeelboost/views";
import { CATEGORY_LABEL } from "@/server/domain/documents";
import { formatKobo } from "@/server/money";
import { formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StatTile, TileRow } from "@/components/ui/Tiles";

export const metadata = { title: "WakeelBoost documents" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

function href(sp: Record<string, string | undefined>, patch: Record<string, string | undefined>, path = "/wakeelboost/documents") {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v) u.set(k, v);
  const s = u.toString();
  return s ? `${path}?${s}` : path;
}

export default async function WakeelboostDocuments({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const r = await wbDocuments(db, session.staffId, access, { q: sp.q, only: sp.only });
  const only = sp.only === "outstanding" || sp.only === "none" ? sp.only : null;

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Documents"
        intro="Documents on file for WakeelBoost cases, and what the closing checklist still expects from offer-pack preparation onward. Open a case to upload, review or replace a document."
        actions={
          <a className="btn" href={href(sp, { dataset: "documents" }, "/api/wakeelboost/export")}>
            <Download {...ic} /> Export CSV
          </a>
        }
      />

      <TileRow label="Document summary">
        <StatTile tone="blue" icon={<FolderOpen {...ic} />} label="Cases in scope" value={r.totals.cases} href={href(sp, { only: undefined })} />
        <StatTile tone="green" icon={<FileCheck2 {...ic} />} label="Cases with documents" value={r.totals.with_documents} />
        <StatTile tone="yellow" icon={<FileText {...ic} />} label="Documents on file" value={r.totals.documents} />
        <StatTile tone="red" icon={<AlarmClock {...ic} />} label="Cases with documents outstanding" value={r.totals.outstanding_cases} hint={`${r.totals.outstanding_items} items`} href={href(sp, { only: "outstanding" })} />
      </TileRow>

      <div className="section-head">
        <h2>Checklist</h2>
        <span className="count">
          {only === "outstanding" ? "Only cases with outstanding documents" : only === "none" ? "Only cases with no documents" : "Every case in scope"}
        </span>
      </div>
      <nav className="tabs" aria-label="Document filter">
        <Link className="tab" href={href(sp, { only: undefined })} aria-current={!only ? "page" : undefined}>
          All
        </Link>
        <Link className="tab" href={href(sp, { only: "outstanding" })} aria-current={only === "outstanding" ? "page" : undefined}>
          Documents outstanding <span className="badge">{r.totals.outstanding_cases}</span>
        </Link>
        <Link className="tab" href={href(sp, { only: "none" })} aria-current={only === "none" ? "page" : undefined}>
          No documents <span className="badge">{r.totals.without_documents}</span>
        </Link>
      </nav>

      <form className="card" method="get" style={{ marginBottom: 16 }} aria-label="Search documents">
        {only && <input type="hidden" name="only" value={only} />}
        <div className="row">
          <div className="field" style={{ minWidth: 280 }}>
            <label htmlFor="q">Search</label>
            <input id="q" name="q" type="search" defaultValue={sp.q ?? ""} placeholder="Reference, customer or initiator" />
          </div>
          <button className="btn btn-primary">Search</button>
          <Link className="btn btn-ghost" href="/wakeelboost/documents">
            Reset
          </Link>
        </div>
      </form>

      {r.categories.length > 0 && (
        <section className="card" aria-labelledby="h-categories" style={{ marginBottom: 16 }}>
          <h2 id="h-categories">By document type</h2>
          <ul className="plain-list small">
            {r.categories.map((c) => (
              <li key={c.category}>
                {CATEGORY_LABEL[c.category] ?? c.category.replace(/_/g, " ")}: <strong>{c.count}</strong>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="card">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Reference</th>
                <th scope="col">Customer</th>
                <th scope="col">Initiator</th>
                <th scope="col">Stage</th>
                <th scope="col" className="num">Docs</th>
                <th scope="col">Last upload</th>
                <th scope="col">Outstanding</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {r.rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="muted">
                    No WakeelBoost cases match these filters.
                  </td>
                </tr>
              ) : (
                r.rows.map((x) => (
                  <tr key={x.id}>
                    <td>
                      <Link className="mono" href={`/requests/${x.id}?tab=documents`}>
                        {x.ref}
                      </Link>
                    </td>
                    <td>
                      {x.customer_name ?? <span className="muted">—</span>}
                      <div className="small muted" data-private="">
                        {formatKobo(x.amount_kobo)}
                      </div>
                    </td>
                    <td>{x.initiator_name}</td>
                    <td className="small">{x.stage_label}</td>
                    <td className="num">{x.document_count}</td>
                    <td className="small muted">{x.last_document_at ? formatLagos(x.last_document_at) : "—"}</td>
                    <td className="small">
                      {!x.checklist_stage ? (
                        <span className="muted">Not at checklist stage</span>
                      ) : x.outstanding.length === 0 ? (
                        <span className="pill pill-green">Nothing outstanding</span>
                      ) : (
                        x.outstanding.map((o) => (
                          <span key={o} className="pill pill-yellow">
                            {o}
                          </span>
                        ))
                      )}
                    </td>
                    <td>
                      <Link className="btn btn-sm" href={`/requests/${x.id}?tab=documents`}>
                        <ListChecks {...ic} /> Open
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
