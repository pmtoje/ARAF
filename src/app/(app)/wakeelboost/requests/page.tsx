import Link from "next/link";
import { redirect } from "next/navigation";
import { Download, FileText } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { WB_GROUPS, WB_GROUP_LABELS, wakeelboostAccess, wbCases, wbFacets, type WbGroup } from "@/server/wakeelboost/views";
import { STAGES, STAGE_LABELS, type Stage } from "@/server/domain/stages";
import { formatKobo } from "@/server/money";
import { formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StageChip } from "@/components/Status";

export const metadata = { title: "WakeelBoost requests" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

function param(sp: Record<string, string | undefined>, patch: Record<string, string | undefined>, base = "/wakeelboost/requests") {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v) u.set(k, v);
  const s = u.toString();
  return s ? `${base}?${s}` : base;
}

export default async function WakeelboostRequests({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const group = sp.group && sp.group in WB_GROUPS ? (sp.group as WbGroup) : null;
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const [list, facets] = await Promise.all([
    wbCases(db, session.staffId, access, {
      q: sp.q,
      group,
      stage: sp.stage,
      status: sp.status,
      initiator: sp.initiator,
      assignee: sp.assignee,
      sort: sp.sort,
      dir: sp.dir,
      page,
      pageSize: 25,
    }),
    wbFacets(db, session.staffId, access),
  ]);
  const wbStages = new Set<string>(Object.values(WB_GROUPS).flat());
  const stageOptions = STAGES.filter((s) => wbStages.has(s));

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="All requests"
        intro="Every WakeelBoost case in your scope, including drafts. Rows open the standard request page, where the workflow, documents and audit trail live."
        actions={
          <a className="btn" href={param(sp, { dataset: "cases" }, "/api/wakeelboost/export")}>
            <Download {...ic} /> Export CSV
          </a>
        }
      />

      <nav className="tabs" aria-label="Stage groups">
        <Link className="tab" href={param(sp, { group: undefined, stage: undefined, page: undefined })} aria-current={!group ? "page" : undefined}>
          All
        </Link>
        {(Object.keys(WB_GROUPS) as WbGroup[]).map((g) => (
          <Link key={g} className="tab" href={param(sp, { group: g, stage: undefined, page: undefined })} aria-current={group === g ? "page" : undefined}>
            {WB_GROUP_LABELS[g]}
          </Link>
        ))}
      </nav>

      <form className="card" method="get" style={{ marginBottom: 16 }} aria-label="Filter WakeelBoost requests">
        {group && <input type="hidden" name="group" value={group} />}
        <div className="grid-3">
          <div className="field">
            <label htmlFor="q">Search</label>
            <input id="q" name="q" type="search" defaultValue={sp.q ?? ""} placeholder="Reference, customer or initiator" />
          </div>
          <div className="field">
            <label htmlFor="stage">Stage</label>
            <select id="stage" name="stage" defaultValue={sp.stage ?? ""}>
              <option value="">Any</option>
              {stageOptions.map((s) => (
                <option key={s} value={s}>
                  {STAGE_LABELS[s as Stage]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="status">Status</label>
            <select id="status" name="status" defaultValue={sp.status ?? ""}>
              <option value="">Any</option>
              {["DRAFT", "IN_PROGRESS", "BOOKED", "CLOSED", "REJECTED", "WITHDRAWN", "EXPIRED", "COMPLETED"].map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="initiator">Initiator</label>
            <select id="initiator" name="initiator" defaultValue={sp.initiator ?? ""}>
              <option value="">Any</option>
              {facets.initiators.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="assignee">Current owner</label>
            <select id="assignee" name="assignee" defaultValue={sp.assignee ?? ""}>
              <option value="">Any</option>
              <option value="unassigned">Awaiting assignment</option>
              {facets.assignees.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="sort">Sort</label>
            <select id="sort" name="sort" defaultValue={sp.sort ?? "updated"}>
              <option value="updated">Last updated</option>
              <option value="submitted">Submitted</option>
              <option value="amount">Amount</option>
              <option value="ref">Reference</option>
              <option value="stage">Stage</option>
              <option value="customer">Customer</option>
            </select>
          </div>
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn btn-primary">Apply filters</button>
          <Link className="btn btn-ghost" href="/wakeelboost/requests">
            Reset
          </Link>
          <span className="small muted" style={{ marginLeft: "auto" }}>
            {list.total} {list.total === 1 ? "case" : "cases"}
          </span>
        </div>
      </form>

      <div className="card">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Reference</th>
                <th scope="col">Customer</th>
                <th scope="col">Initiator</th>
                <th scope="col">Stage</th>
                <th scope="col">Current owner</th>
                <th scope="col" className="num">Requested</th>
                <th scope="col" className="num">Docs</th>
                <th scope="col">Updated</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {list.rows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="muted">
                    No WakeelBoost cases match these filters.
                  </td>
                </tr>
              ) : (
                list.rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link className="mono" href={`/requests/${r.id}`}>
                        {r.ref}
                      </Link>
                    </td>
                    <td>{r.customer_name ?? <span className="muted">—</span>}</td>
                    <td>{r.initiator_name}</td>
                    <td>
                      <StageChip stage={r.stage} status={r.status} />
                    </td>
                    <td>
                      {r.owner_name ? (
                        <>
                          {r.owner_name}
                          {r.owner_role ? <div className="small muted">{r.owner_role}</div> : null}
                        </>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="num" data-private="">
                      {formatKobo(r.amount_kobo)}
                    </td>
                    <td className="num">
                      <FileText className="icon" aria-hidden="true" /> {r.document_count}
                    </td>
                    <td className="small muted">{formatLagos(r.updated_at)}</td>
                    <td>
                      <Link className="btn btn-sm" href={`/requests/${r.id}`}>
                        Open
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {list.pages > 1 && (
        <nav className="row" aria-label="Pages" style={{ marginTop: 16, justifyContent: "center" }}>
          {list.page > 1 && (
            <Link className="btn btn-sm" href={param(sp, { page: String(list.page - 1) })}>
              Previous
            </Link>
          )}
          <span className="small muted">
            Page {list.page} of {list.pages}
          </span>
          {list.page < list.pages && (
            <Link className="btn btn-sm" href={param(sp, { page: String(list.page + 1) })}>
              Next
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
