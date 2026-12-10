import { requireSuperAdmin } from "../guard";
import { db } from "@/server/db";
import { PDO_RULE_KINDS, PDO_RULE_LABELS, routingOverview, type OfficerRow } from "@/server/domain/disbursement-routing";
import { formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { REGIONS } from "@/server/domain/roles";
import { AddRuleForm, CreateZoneForm, OfficerZoneForm, ReasonButton, ZoneCard } from "./Forms";

export const metadata = { title: "Disbursement routing" };
export const dynamic = "force-dynamic";

const ROLE = { DISBURSEMENT_OFFICER_1: "DO1 (initiator)", DISBURSEMENT_OFFICER_2: "DO2 (approver)" } as Record<string, string>;

function OfficerTable({ rows, zones }: { rows: OfficerRow[]; zones: { id: string; name: string }[] }) {
  if (!rows.length) return <p className="small muted">No active Disbursement Officers.</p>;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Officer</th>
            <th>Role</th>
            <th>State on profile</th>
            <th>Zone</th>
            <th>Central team</th>
            <th className="num">Open tasks</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => (
            <tr key={`${o.id}-${o.role}`}>
              <td>
                {o.full_name}
                <span className="small muted" style={{ display: "block" }}>{o.email}</span>
              </td>
              <td>{ROLE[o.role] ?? o.role}</td>
              <td>{o.region ?? <span className="muted">Not set</span>}</td>
              <td>
                {o.zone ? o.zone.name : <span className="muted">None — central only if added</span>}
                <span className="small muted" style={{ display: "block" }}>{o.zone_direct ? "Placed directly" : "From their state"}</span>
                <OfficerZoneForm staffId={o.id} current={o.zone?.name ?? null} direct={o.zone_direct} zones={zones} />
              </td>
              <td>{o.central ? "Yes" : "No"}</td>
              <td className="num">{o.open}</td>
              <td>
                <ReasonButton kind="central" id={o.id} on={!o.central} label={o.central ? "Remove from central" : "Add to central"} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function DisbursementRoutingPage() {
  await requireSuperAdmin();
  const o = await routingOverview(db);
  const dos = o.officers.filter((x) => x.role !== "PRE_DISBURSEMENT_OFFICER");
  const pdos = o.officers.filter((x) => x.role === "PRE_DISBURSEMENT_OFFICER");
  const central = dos.filter((d) => d.central).length;
  const hasCentralPdo = o.rules.some((r) => r.kind === "CENTRAL");
  const products = (await db.query<{ code: string; name: string }>("SELECT code, name FROM products WHERE workflow = 'RETAIL' ORDER BY name")).rows;
  const originators = new Map((await db.query<{ id: string; email: string }>("SELECT id, email FROM staff WHERE id = ANY($1::uuid[])", [o.rules.filter((r) => r.kind === "ORIGINATOR").map((r) => r.value)])).rows.map((r) => [r.id, r.email]));
  const inZone = (zid: string, role: string) => dos.filter((d) => d.zone?.id === zid && d.role === role && !d.central).length;
  const gaps: string[] = [];
  if (o.zones.length < 2) gaps.push("Set up at least two zones: a request never goes to a Disbursement Officer in its own zone, so with one zone everything goes to the central team.");
  if (o.unzoned.length) gaps.push(`${o.unzoned.length} state${o.unzoned.length === 1 ? " is" : "s are"} in no zone (${o.unzoned.slice(0, 6).join(", ")}${o.unzoned.length > 6 ? "…" : ""}): requests from there go to the central team.`);
  for (const z of o.zones)
    for (const r of ["DISBURSEMENT_OFFICER_1", "DISBURSEMENT_OFFICER_2"]) {
      const elsewhere = o.zones.filter((x) => x.id !== z.id).reduce((n, x) => n + inZone(x.id, r), 0);
      if (!elsewhere) gaps.push(`No ${ROLE[r].split(" ")[0]} outside ${z.name}: requests from ${z.name} will go to the central team.`);
    }
  if (!central) gaps.push("The central team is empty: when nobody is available in the opposite zone, the task is left unassigned and Super Admins are emailed.");
  if (!pdos.length) gaps.push("Nobody holds the Pre-disbursement Officer role.");
  else if (!hasCentralPdo) gaps.push("There is no central PDO rule: requests no other rule covers are left unassigned.");

  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Disbursement routing"
        intro="Who receives each step of the two-level disbursement. Disbursement Officers always get requests from a zone other than their own (you name the zones and choose their states below); if nobody is available, the central team takes it, never someone in the request's own zone. Pre-disbursement Officers are chosen by the rules below, most specific first. Every assignment is emailed to the officer."
      />

      <section className="card" aria-labelledby="dr-s" style={{ marginBottom: "var(--space-5)" }}>
        <h2 id="dr-s">Status</h2>
        <p style={{ marginTop: 0 }}>
          Two-level disbursement is <strong>{o.settings?.two_level_enabled ? "on" : "off"}</strong> for retail requests (WakeelBoost keeps its own process). Disbursement cut-off: {o.settings?.cutoff ?? "—"}.
        </p>
        <p className="small muted">
          The switch applies to requests whose signed pack is submitted from now on (and to packs still with Credit Officer 3); requests already past Disbursement Officer 1 finish on the flow they started.
          {o.waiting > 0 ? ` ${o.waiting} disbursement task${o.waiting === 1 ? " is" : "s are"} waiting with nobody assigned.` : ""}
        </p>
        <ReasonButton kind="twoLevel" on={!o.settings?.two_level_enabled} label={o.settings?.two_level_enabled ? "Switch off" : "Switch on"} />
        {gaps.length > 0 && (
          <ul className="small" style={{ margin: "12px 0 0", paddingLeft: 20, lineHeight: 1.6 }}>
            {gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-labelledby="dr-z" style={{ marginBottom: "var(--space-5)" }}>
        <h2 id="dr-z">Zones</h2>
        <p className="small muted" style={{ marginTop: 0 }}>
          Name the zones and choose the states in each. A request&apos;s zone is the state it was originated in (else the initiator&apos;s); an officer&apos;s zone is where you place them, else the state on their staff profile. Changes apply to the next disbursement step assigned.
        </p>
        <div className="dr-zones">
          {o.zones.map((z) => (
            <ZoneCard key={z.id} zone={z} zones={o.zones} allStates={[...REGIONS]} officers={dos.filter((d) => d.zone?.id === z.id).length} />
          ))}
        </div>
        <CreateZoneForm />
      </section>

      <section className="card" aria-labelledby="dr-do" style={{ marginBottom: "var(--space-5)" }}>
        <h2 id="dr-do">Disbursement Officers</h2>
        <p className="small muted" style={{ marginTop: 0 }}>
          Placing an officer directly overrides their state. Central team: {central}.
        </p>
        <OfficerTable rows={dos} zones={o.zones} />
      </section>

      <section className="card" aria-labelledby="dr-pdo">
        <h2 id="dr-pdo">Pre-disbursement Officer rules</h2>
        <p className="small muted" style={{ marginTop: 0 }}>
          Order: originating officer, team, business unit, product, then central. Where several officers match, the one with the fewest open tasks gets it. A request keeps its PDO when it comes back.
        </p>
        {o.rules.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Matches</th>
                  <th>Value</th>
                  <th>Goes to</th>
                  <th>Reason</th>
                  <th>Since</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {o.rules.map((r) => (
                  <tr key={r.id}>
                    <td>{PDO_RULE_LABELS[r.kind]}</td>
                    <td>{r.kind === "ORIGINATOR" ? originators.get(r.value ?? "") ?? r.value : r.kind === "PRODUCT" ? products.find((p) => p.code === r.value)?.name ?? r.value : r.value ?? "—"}</td>
                    <td>{r.staff_name}</td>
                    <td className="small">{r.reason}</td>
                    <td className="small">{formatLagos(r.created_at)}</td>
                    <td>
                      <ReasonButton kind="endRule" id={r.id} label="End rule" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="small muted">No rules yet.</p>
        )}
        <h3 style={{ marginTop: "var(--space-5)" }}>Add a rule</h3>
        <AddRuleForm pdos={pdos.map((p) => ({ id: p.id, name: p.full_name }))} kinds={PDO_RULE_KINDS.map((k) => [k, PDO_RULE_LABELS[k]])} products={products} />
      </section>
    </>
  );
}
