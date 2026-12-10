"use client";
import { useState } from "react";
import { ActionForm, SubmitButton } from "@/components/forms";
import { addPdoRuleAction, endPdoRuleAction, setCentralAction, setTwoLevelAction, zoneAction } from "./actions";

/** A one-line change with a mandatory reason (every routing change is audited). */
export function ReasonButton({ kind, id, on, label }: { kind: "central" | "endRule" | "twoLevel"; id?: string; on?: boolean; label: string }) {
  const [open, setOpen] = useState(false);
  const action = kind === "central" ? setCentralAction : kind === "endRule" ? endPdoRuleAction : setTwoLevelAction;
  if (!open)
    return (
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  return (
    <ActionForm action={action} className="row dr-reason">
      {(st) => (
        <>
          {kind === "central" && <input type="hidden" name="staffId" value={id} />}
          {kind === "central" && <input type="hidden" name="central" value={on ? "1" : "0"} />}
          {kind === "endRule" && <input type="hidden" name="id" value={id} />}
          {kind === "twoLevel" && <input type="hidden" name="enabled" value={on ? "1" : "0"} />}
          <div className="field" style={{ margin: 0, minWidth: 220, flex: 1 }}>
            <input name="reason" required minLength={5} placeholder="Reason (audited)" aria-label="Reason" autoFocus />
            {st.fields?.reason && <span className="err">{st.fields.reason}</span>}
          </div>
          <SubmitButton className="btn btn-dark btn-sm">{label}</SubmitButton>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </>
      )}
    </ActionForm>
  );
}

const KIND_HINT: Record<string, string> = {
  ORIGINATOR: "Email of the RM or officer who starts the request",
  TEAM: "Team name, as on the request",
  BUSINESS_UNIT: "Business unit, as on the request or the initiator's profile",
  PRODUCT: "Product code",
};

export function AddRuleForm({ pdos, kinds, products }: { pdos: { id: string; name: string }[]; kinds: [string, string][]; products: { code: string; name: string }[] }) {
  const [kind, setKind] = useState("CENTRAL");
  return (
    <ActionForm action={addPdoRuleAction} className="stack">
      {(st) => (
        <>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="r-kind">Requests that match</label>
              <select id="r-kind" name="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                {kinds.map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            {kind !== "CENTRAL" && (
              <div className="field">
                <label htmlFor="r-value">Value</label>
                {kind === "PRODUCT" ? (
                  <select id="r-value" name="value" required>
                    {products.map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input id="r-value" name="value" required />
                )}
                <span className="hint">{KIND_HINT[kind]}</span>
                {st.fields?.value && <span className="err">{st.fields.value}</span>}
              </div>
            )}
            <div className="field">
              <label htmlFor="r-staff">Goes to Pre-disbursement Officer</label>
              <select id="r-staff" name="staffId" required disabled={!pdos.length}>
                {pdos.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {!pdos.length && <span className="hint">No one holds the Pre-disbursement Officer role yet. Assign the role in Staff first.</span>}
              {st.fields?.staffId && <span className="err">{st.fields.staffId}</span>}
            </div>
            <div className="field">
              <label htmlFor="r-reason">Reason</label>
              <input id="r-reason" name="reason" required minLength={5} />
              {st.fields?.reason && <span className="err">{st.fields.reason}</span>}
            </div>
          </div>
          <div>
            <SubmitButton className="btn btn-dark">Add rule</SubmitButton>
          </div>
        </>
      )}
    </ActionForm>
  );
}

function ReasonField({ err, id }: { err?: string; id: string }) {
  return (
    <div className="field" style={{ margin: 0, minWidth: 200, flex: 1 }}>
      <label htmlFor={id}>Reason</label>
      <input id={id} name="reason" required minLength={5} placeholder="Audited" />
      {err && <span className="err">{err}</span>}
    </div>
  );
}

export function CreateZoneForm() {
  return (
    <ActionForm action={zoneAction} className="row dr-reason dr-create">
      {(st) => (
        <>
          <input type="hidden" name="op" value="create" />
          <div className="field" style={{ margin: 0, minWidth: 200, flex: 1 }}>
            <label htmlFor="z-new">New zone name</label>
            <input id="z-new" name="name" required minLength={2} maxLength={60} placeholder="e.g. South-West" />
            {st.fields?.name && <span className="err">{st.fields.name}</span>}
          </div>
          <ReasonField id="z-new-r" err={st.fields?.reason} />
          <SubmitButton className="btn btn-dark btn-sm">Create zone</SubmitButton>
        </>
      )}
    </ActionForm>
  );
}

type ZoneLite = { id: string; name: string; states: string[] };
const stateLabel = (s: string) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()).replace(/^Fct\b/, "FCT");

/** One zone: its states, with rename, change states and retire (each with a reason). */
export function ZoneCard({ zone, zones, allStates, officers }: { zone: ZoneLite; zones: ZoneLite[]; allStates: string[]; officers: number }) {
  const [mode, setMode] = useState<"" | "rename" | "states" | "retire">("");
  const owner = new Map(zones.flatMap((z) => z.states.map((s) => [s, z.name] as const)));
  return (
    <div className="dr-zone">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <h3 style={{ margin: 0 }}>{zone.name}</h3>
        <span className="small muted">
          {zone.states.length} state{zone.states.length === 1 ? "" : "s"} · {officers} officer{officers === 1 ? "" : "s"}
        </span>
      </div>
      <p className="small" style={{ margin: "6px 0 10px" }}>
        {zone.states.length ? zone.states.map(stateLabel).join(", ") : <span className="muted">No states yet.</span>}
      </p>
      {!mode && (
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode("states")}>Change states</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode("rename")}>Rename</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode("retire")}>Retire</button>
        </div>
      )}
      {mode && (
        <ActionForm action={zoneAction} className="stack">
          {(st) => (
            <>
              <input type="hidden" name="op" value={mode} />
              <input type="hidden" name="id" value={zone.id} />
              {mode === "rename" && (
                <div className="field" style={{ margin: 0 }}>
                  <label htmlFor={`zn-${zone.id}`}>New name</label>
                  <input id={`zn-${zone.id}`} name="name" defaultValue={zone.name} required minLength={2} maxLength={60} />
                  {st.fields?.name && <span className="err">{st.fields.name}</span>}
                </div>
              )}
              {mode === "states" && (
                <fieldset className="dr-states">
                  <legend className="small">Tick the states in {zone.name}. A state ticked here leaves the zone it is in now.</legend>
                  {allStates.map((s) => {
                    const now = owner.get(s);
                    return (
                      <label key={s} className="small">
                        <input type="checkbox" name="states" value={s} defaultChecked={now === zone.name} /> {stateLabel(s)}
                        {now && now !== zone.name && <span className="muted"> ({now})</span>}
                      </label>
                    );
                  })}
                </fieldset>
              )}
              {mode === "retire" && (
                <p className="small" style={{ margin: 0 }}>
                  {zone.states.length ? `Move its ${zone.states.length} states to another zone first.` : "Officers placed in this zone go back to the zone of their state."}
                </p>
              )}
              <div className="row" style={{ gap: 8, alignItems: "flex-end" }}>
                <ReasonField id={`zr-${zone.id}`} err={st.fields?.reason} />
                <SubmitButton className="btn btn-dark btn-sm">{mode === "rename" ? "Rename" : mode === "states" ? "Save states" : "Retire zone"}</SubmitButton>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode("")}>Cancel</button>
              </div>
            </>
          )}
        </ActionForm>
      )}
    </div>
  );
}

/** Place an officer in a zone directly, or go back to the zone of their state. */
export function OfficerZoneForm({ staffId, current, direct, zones }: { staffId: string; current: string | null; direct: boolean; zones: { id: string; name: string }[] }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(true)}>
        Change zone
      </button>
    );
  return (
    <ActionForm action={zoneAction} className="row dr-reason">
      {(st) => (
        <>
          <input type="hidden" name="op" value="officer" />
          <input type="hidden" name="staffId" value={staffId} />
          <select name="zoneId" defaultValue={direct ? (zones.find((z) => z.name === current)?.id ?? "") : ""} aria-label="Zone">
            <option value="">From the state on their profile</option>
            {zones.map((z) => (
              <option key={z.id} value={z.id}>
                {z.name}
              </option>
            ))}
          </select>
          <div className="field" style={{ margin: 0, minWidth: 180, flex: 1 }}>
            <input name="reason" required minLength={5} placeholder="Reason (audited)" aria-label="Reason" />
            {st.fields?.reason && <span className="err">{st.fields.reason}</span>}
          </div>
          <SubmitButton className="btn btn-dark btn-sm">Save</SubmitButton>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </>
      )}
    </ActionForm>
  );
}
