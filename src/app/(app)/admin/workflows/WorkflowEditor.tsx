"use client";
import { useId, useMemo, useState } from "react";
import { ActionForm, SubmitButton } from "@/components/forms";
import {
  MAX_KOBO,
  MIN_KOBO,
  ROLE_NAMES,
  ROUTES,
  STAGES_BY_FAMILY,
  definitionWarnings,
  diffDefinitions,
  stageName,
  naira,
  planRoute,
  sameDefinition,
  validateDefinition,
  type Family,
  type RetailPolicy,
  type RouteKey,
  type RouteStage,
  type WorkflowDefinition,
} from "@/lib/approval-workflow";
import { publishWorkflowAction } from "./actions";
import { CreditBoard, RouteBoard } from "./StudioBoards";

type ProductConfigInfo = { policy: RetailPolicy; headOfUnitDistinct: boolean; version: number } | null;
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** ₦ amount field holding kobo. Empty = null (no bound). Invalid text = NaN (reported by validation). */
function NairaInput({ id, value, onChange, placeholder, label }: { id: string; value: number | null; onChange: (k: number | null) => void; placeholder?: string; label: string }) {
  const [text, setText] = useState(value === null || Number.isNaN(value) ? "" : (value / 100).toFixed(2).replace(/\.00$/, ""));
  return (
    <input
      id={id}
      inputMode="decimal"
      aria-label={label}
      placeholder={placeholder}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const t = e.target.value.replace(/[₦,\s]/g, "");
        if (!t) return onChange(null);
        onChange(/^\d+(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : Number.NaN);
      }}
    />
  );
}

const ORIGINATORS: Record<Family, { v: string; l: string }[]> = {
  RETAIL: [
    { v: "RM", l: "Relationship Manager" },
    { v: "TEAM_LEAD", l: "Team Lead" },
    { v: "UNIT_HEAD", l: "Unit Head – Retail Sales" },
    { v: "DELIGHT_OFFICER", l: "Delight Officer (requests started before the channel was retired)" },
  ],
  WAKEELBOOST: [
    { v: "RM", l: "Relationship Manager" },
    { v: "ANM", l: "Agent Network Manager" },
    { v: "MERCHANT_OFFICER", l: "Merchant Officer" },
  ],
  ALTPHONES: [
    { v: "DO", l: "Delight Officer" },
    { v: "SA", l: "Smile Associate" },
  ],
};

function RouteList({ def, input }: { def: WorkflowDefinition; input: Parameters<typeof planRoute>[1] }) {
  const r = planRoute(def, input);
  return (
    <>
      <ol className="wf-route">
        {r.stages.map((s, i) => (
          <li key={i}>
            <strong>{s.name}</strong>
            {s.roles.length > 0 && <span> · {s.roles.map((x) => ROLE_NAMES[x] ?? x).join(" / ")}</span>}
            {s.note && <span className="small muted"> · {s.note}</span>}
          </li>
        ))}
      </ol>
      {r.errors.map((e) => (
        <p key={e} className="err">
          {e}
        </p>
      ))}
    </>
  );
}

function Simulation({ family, current, draft, productConfig, changed }: { family: Family; current: WorkflowDefinition; draft: WorkflowDefinition; productConfig: ProductConfigInfo; changed: boolean }) {
  const uid = useId();
  const [amount, setAmount] = useState<number | null>(1_500_000_000);
  const [originator, setOriginator] = useState(ORIGINATORS[family][0].v);
  const [policy, setPolicy] = useState<RetailPolicy>(productConfig?.policy ?? "STANDARD");
  const [hou, setHou] = useState(productConfig?.headOfUnitDistinct ?? true);
  const [which, setWhich] = useState<"current" | "draft">("current");
  const [segment, setSegment] = useState<"" | "DBC" | "NON_DBC">("");
  const valid = amount !== null && !Number.isNaN(amount) && amount >= MIN_KOBO;
  const input = { amountKobo: amount ?? 0, initiatorRole: originator, policy, headOfUnitDistinct: hou, channel: originator as "DO" | "SA", segment: segment || null };
  return (
    <section className="card" aria-labelledby={`${uid}-sim`} style={{ marginTop: "var(--space-5)" }}>
      <div className="card-head">
        <h2 id={`${uid}-sim`}>Simulate a request</h2>
      </div>
      <p className="small muted" style={{ marginTop: 0 }}>
        Shows the approval route a request would follow, using the same routing as real submissions. Nothing is created and no approval is triggered.
      </p>
      <div className="wf-sim-form">
        <div className="field">
          <label htmlFor={`${uid}-amt`}>Financing amount (₦)</label>
          <NairaInput id={`${uid}-amt`} label="Financing amount" value={amount} onChange={setAmount} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-orig`}>{family === "ALTPHONES" ? "Channel" : "Originated by"}</label>
          <select id={`${uid}-orig`} value={originator} onChange={(e) => setOriginator(e.target.value)}>
            {ORIGINATORS[family].map((o) => (
              <option key={o.v} value={o.v}>
                {o.l}
              </option>
            ))}
          </select>
        </div>
        {family !== "ALTPHONES" && originator === "RM" && (
          <div className="field">
            <label htmlFor={`${uid}-seg`}>RM classification</label>
            <select id={`${uid}-seg`} value={segment} onChange={(e) => setSegment(e.target.value as "" | "DBC" | "NON_DBC")}>
              <option value="">Not yet classified (existing route)</option>
              <option value="DBC">DBC</option>
              <option value="NON_DBC">Non-DBC (RBE → CX → Credit Officer → E-commerce Unit Head → Divisional Head)</option>
            </select>
          </div>
        )}
        {family === "RETAIL" && (
          <>
            <div className="field">
              <label htmlFor={`${uid}-pol`}>Approval policy</label>
              <select id={`${uid}-pol`} value={policy} onChange={(e) => setPolicy(e.target.value as RetailPolicy)}>
                <option value="STANDARD">Standard{productConfig?.policy === "STANDARD" ? " (current product configuration)" : ""}</option>
                <option value="RETAIL_CX_V1">CX policy{productConfig?.policy === "RETAIL_CX_V1" ? " (current product configuration)" : ""}</option>
              </select>
            </div>
            <label className="check small" style={{ alignSelf: "end" }}>
              <input type="checkbox" checked={hou} onChange={(e) => setHou(e.target.checked)} />
              <span>Product configuration requires a distinct Head of Unit stage</span>
            </label>
          </>
        )}
        {changed && (
          <div className="field">
            <label htmlFor={`${uid}-w`}>Workflow</label>
            <select id={`${uid}-w`} value={which} onChange={(e) => setWhich(e.target.value as "current" | "draft")}>
              <option value="current">Published version</option>
              <option value="draft">Your unpublished changes</option>
            </select>
          </div>
        )}
      </div>
      {valid ? <RouteList def={which === "draft" && changed ? draft : current} input={input} /> : <p className="err">Enter an amount of at least {naira(MIN_KOBO)}.</p>}
    </section>
  );
}

export function WorkflowEditor({ product, current, version, productConfig }: { product: { code: string; name: string; family: Family }; current: WorkflowDefinition; version: number; productConfig: ProductConfigInfo }) {
  const uid = useId();
  const [draft, setDraft] = useState<WorkflowDefinition>(() => clone(current));
  const [reason, setReason] = useState("");
  const family = product.family;
  const problems = useMemo(() => validateDefinition(draft, family), [draft, family]);
  const warnings = useMemo(() => definitionWarnings(draft, family), [draft, family]);
  const changes = useMemo(() => diffDefinitions(current, draft), [current, draft]);
  const changed = !sameDefinition(current, draft);
  const ready = changed && problems.length === 0 && reason.trim().length >= 20;
  const sampleAmounts = [100_000_000, 1_000_000_000, 3_000_000_000];
  const usesBands = family !== "ALTPHONES" && Object.entries(draft.routes).some(([k, list]) => (list ?? []).some((s) => s.stage === "SECOND_CREDIT_REVIEW" || (s.stage === "FIRST_CREDIT_REVIEW" && k !== "cx")));
  const setRoute = (k: RouteKey, list: RouteStage[]) => setDraft({ ...draft, routes: { ...draft.routes, [k]: list } });
  const sampleInput = (a: number) => ({ amountKobo: a, initiatorRole: family === "ALTPHONES" ? "SMILE_ASSOCIATE" : "RM", channel: "SA" as const, policy: productConfig?.policy ?? "STANDARD", headOfUnitDistinct: productConfig?.headOfUnitDistinct ?? true });

  return (
    <>
      <div className="wf-layout">
        <div className="stack">
          {ROUTES[family].map(({ key, label, help }) => (
            <section key={key} className="card" aria-labelledby={`${uid}-${key}`}>
              <div className="card-head">
                <h2 id={`${uid}-${key}`}>{label}</h2>
                {family === "RETAIL" && productConfig && key !== "nonDbc" && productConfig.policy === (key === "standard" ? "STANDARD" : "RETAIL_CX_V1") && <span className="badge badge-blue">Used by the current product configuration</span>}
              </div>
              <p className="small muted" style={{ marginTop: 0 }}>
                {help} Approvals run one after another, left to right. Every stage is optional: drag cards to reorder them, drag one to the tray to remove it, or click a card to set when it applies. A stage only reaches requests it can serve (shown on the card), and nobody ever approves their own request: that stage passes to the next approver.
              </p>
              <RouteBoard
                label={label}
                routeKey={key}
                available={STAGES_BY_FAMILY[family]}
                stages={draft.routes[key] ?? []}
                onChange={(st) => setRoute(key, st)}
                renderSettings={(st, _i, set) => (
                  <div className="wf-cond">
                    <div className="field">
                      <label htmlFor={`${uid}-${key}-${st.stage}-min`}>Applies from (₦, optional)</label>
                      <NairaInput key={`${key}-${st.stage}-min`} id={`${uid}-${key}-${st.stage}-min`} label={`${stageName(st.stage, key)} applies from`} value={st.minKobo} onChange={(v) => set({ minKobo: v })} placeholder="Any amount" />
                    </div>
                    <div className="field">
                      <label htmlFor={`${uid}-${key}-${st.stage}-max`}>Up to (₦, optional)</label>
                      <NairaInput key={`${key}-${st.stage}-max`} id={`${uid}-${key}-${st.stage}-max`} label={`${stageName(st.stage, key)} applies up to`} value={st.maxKobo} onChange={(v) => set({ maxKobo: v })} placeholder="Any amount" />
                    </div>
                    {st.stage === "HEAD_OF_UNIT_APPROVAL" && (
                      <label className="check small">
                        <input type="checkbox" checked={!!st.followProductConfig} onChange={(e) => set({ followProductConfig: e.target.checked || undefined })} />
                        <span>Only when the product configuration requires a distinct Head of Unit stage</span>
                      </label>
                    )}
                  </div>
                )}
              />
            </section>
          ))}
          {family !== "ALTPHONES" && (
            <section className="card" aria-labelledby={`${uid}-bands`}>
              <div className="card-head">
                <h2 id={`${uid}-bands`}>Credit routes by amount</h2>
              </div>
              <p className="small muted" style={{ marginTop: 0 }}>
                {usesBands
                  ? `Who does the first and concurring credit reviews at each amount. Routes must cover ${naira(MIN_KOBO)} – ${naira(MAX_KOBO)} without gaps or overlaps so every request can be routed. A role above its usual credit authority is allowed and shown as a warning.`
                  : "No route uses the first or concurring credit review at the moment, so these credit routes are not used. They are kept in case a credit review stage is added back."}
              </p>
              <CreditBoard
                bands={draft.creditBands ?? []}
                onChange={(b) => setDraft({ ...draft, creditBands: b })}
                amountField={(b, i, which) => (
                  <div className="field" key={which}>
                    <label htmlFor={`${uid}-b${i}-${which}`}>{which === "min" ? "From (₦)" : "Up to (₦)"}</label>
                    <NairaInput
                      key={`${which}-${i}-${(draft.creditBands ?? []).length}`}
                      id={`${uid}-b${i}-${which}`}
                      label={`Route ${i + 1} ${which === "min" ? "from" : "up to"}`}
                      value={which === "min" ? b.minKobo : b.maxKobo}
                      onChange={(v) => setDraft({ ...draft, creditBands: (draft.creditBands ?? []).map((x, j) => (j === i ? { ...x, [which === "min" ? "minKobo" : "maxKobo"]: v ?? Number.NaN } : x)) })}
                    />
                  </div>
                )}
              />
            </section>
          )}
        </div>

        <aside className="card wf-preview" aria-labelledby={`${uid}-prev`}>
          <h2 id={`${uid}-prev`}>Preview changes</h2>
          {!changed ? (
            <p className="small muted">No changes yet. Edit the workflow to see a comparison with version {version}.</p>
          ) : (
            <>
              <p className="eyebrow">Changes from version {version}</p>
              <ul className="small wf-changes">
                {changes.map((c, i) => (
                  <li key={i} className={`wf-ch wf-ch-${c.kind.toLowerCase()}`}>
                    {c.text}
                  </li>
                ))}
              </ul>
              <p className="eyebrow">Example routes: published → proposed</p>
              {sampleAmounts.map((a) => {
                const before = planRoute(current, sampleInput(a)).stages.filter((s) => s.stage !== "NOTE").map((s) => s.name);
                const after = planRoute(draft, sampleInput(a)).stages.filter((s) => s.stage !== "NOTE").map((s) => s.name);
                return (
                  <div key={a} className="wf-compare small">
                    <strong>{naira(a)}</strong>
                    <span className="muted">{before.join(" → ") || "No approval"}</span>
                    {before.join() !== after.join() ? <span>{after.join(" → ") || "No approval: straight to offer preparation"}</span> : <span className="muted">(unchanged)</span>}
                  </div>
                );
              })}
            </>
          )}
          {changed && problems.length > 0 && (
            <div className="alert alert-warn" role="alert">
              <div>
                <strong>This workflow cannot be published yet:</strong>
                <ul className="small">
                  {problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {changed && warnings.length > 0 && (
            <div className="alert alert-info" role="status">
              <div>
                <strong>Please note (recorded with the published version):</strong>
                <ul className="small">
                  {warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          <ActionForm action={publishWorkflowAction} refreshOnSuccess={false}>
            {(st) => (
              <>
                <input type="hidden" name="productCode" value={product.code} />
                <input type="hidden" name="expectedVersion" value={version} />
                <input type="hidden" name="definition" value={JSON.stringify(draft)} />
                <div className="field">
                  <label htmlFor={`${uid}-reason`}>Reason for this change</label>
                  <textarea id={`${uid}-reason`} name="reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={!!st.fields?.reason} aria-describedby={`${uid}-reason-h`} />
                  <p id={`${uid}-reason-h`} className="small muted" style={{ margin: 0 }}>
                    Required (at least 20 characters), e.g. the approving memo or committee decision.
                  </p>
                  {st.fields?.reason && <p className="err">{st.fields.reason}</p>}
                </div>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <SubmitButton disabled={!ready}>Publish version {version + 1}</SubmitButton>
                  {changed && (
                    <button type="button" className="btn" onClick={() => setDraft(clone(current))}>
                      Discard changes
                    </button>
                  )}
                </div>
                <p className="small muted" style={{ margin: 0 }}>
                  Only a Super Admin can publish. It takes effect immediately for requests submitted afterwards; requests already submitted keep their route. The change is recorded with your name and reason.
                </p>
              </>
            )}
          </ActionForm>
        </aside>
      </div>
      <Simulation family={family} current={current} draft={draft} productConfig={productConfig} changed={changed} />
    </>
  );
}

/** Restore an earlier version by publishing it again as a new version (with a reason). */
export function RestoreForm({ productCode, restoreFromId, restoreVersion, expectedVersion }: { productCode: string; restoreFromId: string; restoreVersion: number; expectedVersion: number }) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
        Restore version {restoreVersion}…
      </button>
    );
  return (
    <ActionForm action={publishWorkflowAction} refreshOnSuccess={false} className="stack wf-restore">
      {(st) => (
        <>
          <input type="hidden" name="productCode" value={productCode} />
          <input type="hidden" name="expectedVersion" value={expectedVersion} />
          <input type="hidden" name="restoreFromId" value={restoreFromId} />
          <div className="field">
            <label htmlFor={`${uid}-r`}>Reason for restoring version {restoreVersion}</label>
            <textarea id={`${uid}-r`} name="reason" rows={2} aria-invalid={!!st.fields?.reason} />
            {st.fields?.reason && <p className="err">{st.fields.reason}</p>}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <SubmitButton>Publish as version {expectedVersion + 1}</SubmitButton>
            <button type="button" className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
    </ActionForm>
  );
}
