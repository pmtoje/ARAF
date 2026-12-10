import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSuperAdmin } from "../../guard";
import { db } from "@/server/db";
import { ROLES, ROLE_LABELS, REGIONS, SINGLE_HOLDER_ROLES, type Role } from "@/server/domain/roles";
import { formatLagos } from "@/server/time";
import { EditStaffForm, GrantRoleForm, RevokeRoleButton, StatusButton } from "../../AdminForms";

export const metadata = { title: "Staff member" };

export default async function StaffDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { session } = await requireSuperAdmin();
  const { id } = await params;
  const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const s = (await db.query("SELECT * FROM staff WHERE id = $1", [id])).rows[0];
  if (!s) notFound();
  const assignments = (
    await db.query(
      `SELECT ra.*, g.full_name AS granted_by_name, r.full_name AS revoked_by_name FROM role_assignments ra
         LEFT JOIN staff g ON g.id = ra.granted_by LEFT JOIN staff r ON r.id = ra.revoked_by WHERE ra.staff_id = $1 ORDER BY ra.active DESC, ra.granted_at DESC`,
      [id],
    )
  ).rows;
  const holders = (await db.query("SELECT role, staff_id FROM role_assignments WHERE active AND role = ANY($1::text[])", [SINGLE_HOLDER_ROLES])).rows;
  const self = id === session.staffId;
  const open = Number((await db.query("SELECT count(*) AS n FROM tasks WHERE assignee_id = $1 AND status = 'OPEN'", [id])).rows[0].n);
  const roleScope = assignments.find((a) => a.active && (a.region || a.business_unit)) ?? {};
  const region = s.region ?? roleScope.region ?? null;
  const businessUnit = s.business_unit ?? roleScope.business_unit ?? null;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="small muted" style={{ margin: 0 }}><Link href="/admin/staff">Staff &amp; roles</Link></p>
          <h1>{s.full_name}</h1>
          <p>{s.email} · {region ?? "No state"} · {businessUnit ?? "No unit"} · {open} open task(s)</p>
        </div>
        {!self && <StatusButton staffId={id} status={s.status} />}
      </div>
      {sp.created && <div className="alert alert-success" style={{ marginBottom: 12 }}>Added to the bank directory. Now assign their role below.</div>}
      {self && <div className="alert alert-info" style={{ marginBottom: 12 }}>You cannot change your own role assignments or status (separation of duties).</div>}
      <div className="card">
        <h2>Staff details</h2>
        <p className="small muted" style={{ marginTop: 0 }}>Correct the person&apos;s name, state or business unit here. This is what the staff list shows; no re-upload is needed.</p>
        <EditStaffForm staffId={id} fullName={s.full_name} region={region} businessUnit={businessUnit} regions={[...REGIONS]} />
      </div>
      <div className="card">
        <h2>Role assignments</h2>
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Role</th><th>Scope</th><th>Granted</th><th>Status</th><th /></tr></thead>
            <tbody>
              {assignments.length === 0 && <tr><td colSpan={5} className="empty">No assignments.</td></tr>}
              {assignments.map((a) => (
                <tr key={a.id}>
                  <td>{ROLE_LABELS[a.role as Role] ?? a.role}</td>
                  <td className="small">{(a.regions?.length ? a.regions.join(", ") : a.region) ?? "—"} {a.business_unit && `· ${a.business_unit}`}{a.role === "TEAM_LEAD" ? ` · ${a.teams?.length ? `teams ${a.teams.join(", ")}` : "all teams"}` : a.team ? ` · team ${a.team}` : ""}</td>
                  <td className="small">{formatLagos(a.granted_at)}{a.granted_by_name && <div className="muted">by {a.granted_by_name}</div>}</td>
                  <td>{a.active ? <span className="badge badge-green">Active</span> : <span className="badge">Revoked {formatLagos(a.revoked_at)}{a.revoked_by_name && ` by ${a.revoked_by_name}`}</span>}</td>
                  <td>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                      {a.active && a.role === "TEAM_LEAD" && <Link className="btn btn-sm btn-ghost" href="/admin/team-leads">Edit coverage</Link>}
                      {a.active && !self && <RevokeRoleButton staffId={id} role={a.role} />}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {!self && s.status === "ACTIVE" && (
        <div className="card">
          <h2>Grant role</h2>
          <p className="small muted">The North/South ANM Lead positions have a single holder. Credit Lead 1/2 and Product Manager (Altpower) may be held by several people at once. ANM requires a state. Legal/Shariah reviewers must first be in the approved recipient group. To change an existing Team Lead&apos;s states or teams, use <Link href="/admin/team-leads">Team Lead coverage</Link> — there is no need to revoke the role.</p>
          <GrantRoleForm
            staffId={id}
            regions={[...REGIONS]}
            roles={ROLES.filter((r) => !assignments.some((a) => a.active && a.role === r)).map((r) => {
              const h = holders.find((x) => x.role === r);
              return { value: r, label: `${ROLE_LABELS[r]}${h ? " (position filled)" : ""}` };
            })}
          />
        </div>
      )}
    </>
  );
}
