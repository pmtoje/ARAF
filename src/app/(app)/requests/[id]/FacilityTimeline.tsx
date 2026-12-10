import { AlertTriangle, Bot, Clock, UserRound } from "lucide-react";
import type { FacilityState } from "@/server/domain/facility-timeline";
import { formatLagos } from "@/server/time";

const dur = (hours: number) => (hours < 1 ? `${Math.max(1, Math.round(hours * 60))}m` : hours < 48 ? `${Math.round(hours * 10) / 10}h` : `${Math.round((hours / 24) * 10) / 10}d`);
const ic = { className: "icon", "aria-hidden": true } as const;

/** Where the facility is, who has it, what happens next and why it may be late. Recorded facts only. */
export function FacilityTimeline({ s }: { s: FacilityState }) {
  const ownerText =
    s.owner.kind === "FINISHED" ? "Finished" : s.owner.kind === "SYSTEM" ? "ARAF Autopilot" : s.owner.kind === "NONE" ? `Nobody assigned${s.owner.role ? ` (${s.owner.role})` : ""}` : s.owner.name ?? s.owner.role ?? "—";
  const used = s.sla ? Math.min(100, Math.round((s.sla.elapsedHours / s.sla.targetHours) * 100)) : 0;
  return (
    <section className="card facility-now" aria-label="Where this facility is">
      <div className="fn-grid">
        <div>
          <p className="eyebrow">Now</p>
          <p className="fn-v">{s.stageLabel}</p>
          {s.enteredAt && <p className="small muted">since {formatLagos(s.enteredAt)}</p>}
        </div>
        <div>
          <p className="eyebrow">With</p>
          <p className="fn-v" style={{ color: s.owner.kind === "NONE" ? "var(--danger)" : undefined }}>
            {s.owner.kind === "SYSTEM" ? <Bot {...ic} /> : <UserRound {...ic} />} {ownerText}
          </p>
          {s.owner.kind === "PERSON" && s.owner.name && s.owner.role && <p className="small muted">{s.owner.role}</p>}
        </div>
        <div className="fn-next">
          <p className="eyebrow">Next</p>
          <p className="small" style={{ margin: 0 }}>{s.nextAction}</p>
        </div>
        <div>
          <p className="eyebrow">Service time</p>
          {s.sla ? (
            <>
              <p className="fn-v" style={{ color: s.sla.breached ? "var(--danger)" : undefined }}>
                <Clock {...ic} /> {s.sla.breached ? `${dur(-s.sla.remainingHours)} over` : `${dur(s.sla.remainingHours)} left`}
              </p>
              <div className="fn-meter" role="img" aria-label={`${dur(s.sla.elapsedHours)} of ${s.sla.targetHours} hours used`}>
                <i style={{ width: `${used}%`, background: s.sla.breached ? "var(--danger)" : used > 75 ? "var(--action)" : "var(--success)" }} />
              </div>
              <p className="small muted">{dur(s.sla.elapsedHours)} of {s.sla.targetHours}h</p>
            </>
          ) : (
            <p className="small muted" style={{ margin: 0 }}>{s.finished ? "Complete" : "No service target for this stage"}</p>
          )}
        </div>
      </div>
      {s.offer && (
        <p className={`fn-offer ${s.offer.tone}`}>
          <a href="#closing-documents">{s.offer.label}</a>
          {s.offer.at && <span className="small muted"> · {formatLagos(s.offer.at)}</span>}
        </p>
      )}
      {s.delay.length > 0 && (
        <ul className="fn-delay">
          {s.delay.map((d) => (
            <li key={d.reason} className={d.tone}>
              <AlertTriangle {...ic} /> {d.reason}
            </li>
          ))}
        </ul>
      )}
      {s.stages.length > 0 && (
        <details className="fn-more">
          <summary className="small">
            Time at each stage · {s.counts.approvals} approval(s) · {s.counts.returns} return(s) · {s.counts.exceptions} exception(s) · {s.counts.documentAmendments} document amendment(s)
          </summary>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Stage</th><th>Time</th><th>Visits</th></tr></thead>
              <tbody>
                {s.stages.map((st) => (
                  <tr key={st.stage}>
                    <td>{st.label}{st.open && <span className="badge badge-yellow" style={{ marginLeft: 6 }}>Now</span>}</td>
                    <td className="tnum">{dur(st.hours)}</td>
                    <td className="tnum">{st.visits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {s.transactionReferences.length > 0 && (
            <p className="small" style={{ margin: "8px 0 0" }}>
              Recorded references: {s.transactionReferences.map((r) => `${r.reference} (${r.event.toLowerCase()}, ${formatLagos(r.at)})`).join(" · ")}
            </p>
          )}
        </details>
      )}
    </section>
  );
}
