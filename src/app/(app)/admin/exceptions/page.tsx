import Link from "next/link";
import { requireSuperAdmin } from "../guard";
import { db } from "@/server/db";
import { rerouteOptionsForTask } from "@/server/domain/admin";
import { STAGE_LABELS, type Stage } from "@/server/domain/stages";
import { ROLE_LABELS, type Role } from "@/server/domain/roles";
import { formatDuration, formatLagos } from "@/server/time";
import { AssignForm } from "../AdminForms";

export const metadata = { title: "Assignment exceptions" };

const scopeText = (region: string | null, team: string | null) => [team ? `team ${team}` : null, region ?? null].filter(Boolean).join(" / ");

/** Plain-language reason a stage has nobody eligible, with the usual cause and where to fix it. */
function NoEligible({ stage, role, note, region, team }: { stage: string; role: string; note?: string | null; region: string | null; team: string | null }) {
  const teamLead = stage === "TEAM_LEAD_REVIEW";
  return (
    <div className="alert alert-warn" role="status">
      <div className="stack" style={{ gap: 6 }}>
        <strong>{teamLead ? "No Team Lead covers this request." : `No eligible ${ROLE_LABELS[role as Role] ?? role} is available.`}</strong>
        <span className="small">
          {teamLead
            ? "A Team Lead must be active, in the request's state, and named for the request's team (or cover the whole state). A team-name mismatch — for example the RM is tagged RETAIL while the Team Leads are tagged RETAIL LAGOS — leaves the request with nobody eligible."
            : "The officer must hold the required role, be in the request's state/team, and not have already decided on this request. A mismatched state or team name leaves nobody eligible."}
        </span>
        {(note || region || team) && <span className="small muted">This request needs: {note ?? scopeText(region, team)}</span>}
        <span>
          {teamLead ? <Link className="btn btn-sm" href="/admin/team-leads">Open Team Lead coverage</Link> : <Link className="btn btn-sm" href="/admin/staff">Open Staff &amp; roles</Link>}
        </span>
      </div>
    </div>
  );
}

export default async function Exceptions({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireSuperAdmin();
  const sp = await searchParams;
  const unassigned = (
    await db.query(
      `SELECT t.*, a.ref, a.customer_name, a.region, a.team FROM tasks t JOIN applications a ON a.id = t.application_id WHERE t.status = 'OPEN' AND t.assignee_id IS NULL ORDER BY t.entered_at`,
    )
  ).rows;
  const lookup = sp.ref
    ? (await db.query(`SELECT t.*, a.ref, a.customer_name, a.region, a.team, s.full_name AS assignee_name FROM tasks t JOIN applications a ON a.id = t.application_id LEFT JOIN staff s ON s.id = t.assignee_id WHERE t.status = 'OPEN' AND upper(a.ref) = upper($1)`, [sp.ref])).rows[0]
    : null;
  const rows = await Promise.all(unassigned.map(async (t) => ({ t, eligible: await rerouteOptionsForTask(t.id) })));
  const lookupEligible = lookup ? await rerouteOptionsForTask(lookup.id) : [];
  const lookupOther = lookup ? lookupEligible.filter((e) => e.staff_id !== lookup.assignee_id) : [];
  const option = (e: { staff_id: string; full_name: string; role: Role }, currentId?: string | null) => ({
    value: e.staff_id,
    label: `${e.full_name} (${ROLE_LABELS[e.role] ?? e.role})${currentId === e.staff_id ? " — currently assigned" : ""}`,
  });
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Assignment exceptions</h1>
          <p>Stages with no active, eligible assignee. A stage can never be skipped: provision or grant the role, then assign. Only eligible officers (role, state/team scope, separation of duties) are offered. A Team Lead review goes only to a Team Lead in the request&apos;s state and team — a team-name mismatch (for example RETAIL vs RETAIL LAGOS) is the usual reason nobody is offered; fix coverage in <Link href="/admin/team-leads">Team Lead coverage</Link>. A credit review can be rerouted to any Credit Officer 1, 2 or 3 or a CX Credit Reviewer; automatic routing still follows the amount-band rules.</p>
        </div>
      </div>
      {rows.length === 0 && <div className="card"><p className="muted" style={{ margin: 0 }}>No unassigned stages.</p></div>}
      {rows.map(({ t, eligible }) => (
        <div className="card" key={t.id}>
          <div className="card-head">
            <h2><span className="mono">{t.ref}</span> · {t.customer_name}</h2>
            <span className="badge badge-red">Waiting {formatDuration(Date.now() - new Date(t.entered_at).getTime())}</span>
          </div>
          <p className="small">{STAGE_LABELS[t.stage as Stage]} · requires {ROLE_LABELS[t.assignee_role as Role] ?? t.assignee_role} · since {formatLagos(t.entered_at)}{t.assignment_note ? ` · ${t.assignment_note}` : ""}</p>
          {eligible.length === 0 ? (
            <NoEligible stage={t.stage} role={t.assignee_role} note={t.assignment_note} region={t.region} team={t.team} />
          ) : (
            <AssignForm taskId={t.id} eligible={eligible.map((e) => option(e))} />
          )}
        </div>
      ))}
      <div className="card">
        <h2>Reroute any open case</h2>
        <p className="small muted" style={{ marginTop: 0 }}>
          Enter the request ID to hand an assigned or waiting case to another eligible officer in the request&apos;s state/team. A Team Lead review can only go to a Team Lead in that state. A credit review can go to any Credit Officer 1, 2 or 3 or a CX Credit Reviewer.
        </p>
        <form method="get" className="row" style={{ alignItems: "end" }}>
          <div className="field"><label htmlFor="ref">Request ID</label><input id="ref" name="ref" defaultValue={sp.ref ?? ""} placeholder="ARAF-2026-001001" /></div>
          <button className="btn">Find</button>
        </form>
        {sp.ref && !lookup && <p className="small muted">No open task found for that request. Check the request ID, or the case may be completed, closed, rejected or withdrawn — only a case with an open task can be rerouted.</p>}
        {lookup && (
          <div className="stack" style={{ marginTop: 12 }}>
            <p className="small" style={{ margin: 0 }}>
              <Link href={`/requests/${lookup.application_id}`}>{lookup.ref}</Link> · {STAGE_LABELS[lookup.stage as Stage]} · currently {lookup.assignee_name ?? "unassigned"}
              {" · "}
              <Link className="muted" href={`/admin/audit?ref=${lookup.ref}`}>audit trail</Link>
            </p>
            <h3 style={{ fontSize: 15, margin: 0 }}>Reroute to an officer</h3>
            <p className="small muted" style={{ margin: 0 }}>The officer must hold a role eligible for this stage and be in the request&apos;s state/team. A credit review can go to any Credit Officer 1, 2 or 3 or a CX Credit Reviewer. The current assignee is shown separately, not offered again.</p>
            {lookupOther.length === 0 ? (
              lookup.assignee_id && lookupEligible.length > 0 ? (
                <p className="small muted" role="status">The only eligible officer for this stage is the current assignee{lookup.assignee_name ? `, ${lookup.assignee_name}` : ""}. Grant the required role to another officer in the same state/team to reroute it.</p>
              ) : (
                <NoEligible stage={lookup.stage} role={lookup.assignee_role} note={lookup.assignment_note} region={lookup.region} team={lookup.team} />
              )
            ) : (
              <AssignForm taskId={lookup.id} actionLabel="Reroute" eligible={lookupOther.map((e) => option(e))} />
            )}
          </div>
        )}
      </div>
    </>
  );
}
