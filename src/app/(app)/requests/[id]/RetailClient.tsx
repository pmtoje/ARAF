"use client";
import { useState } from "react";
import { ActionForm, SubmitButton } from "@/components/forms";
import { CommentField } from "@/components/motion";
import { AmountInput } from "@/components/inputs";
import { taskActionAction } from "../actions";
import { VerifyButton, type VerifyProps } from "@/components/VerifyDialog";
import {
  closeFacilityAction,
  concludeTransactionAction,
  decideExceptionAction,
  finalAssessmentAction,
  fulfilmentTaskAction,
  paymentEventAction,
  repaymentAction,
  restructureDecisionAction,
  reviewDocumentAction,
  saveOfferPackDetailsAction,
  servicingAction,
  suspensionAction,
  withdrawAction,
} from "../retail-actions";

type Hidden = Record<string, string>;
const Hiddens = ({ h }: { h: Hidden }) => (
  <>
    {Object.entries(h).map(([k, v]) => (
      <input key={k} type="hidden" name={k} value={v} />
    ))}
  </>
);

/** Business review decision with mandatory comments; Team Lead also records visit comments and the RM photo confirmation. */
export function BusinessDecisionForm({ hidden, action, label, visitRequired, rmPhotoRequired, doneHref, hint, verify, commentLabel }: { hidden: Hidden; action: string; label: string; visitRequired: boolean; rmPhotoRequired: boolean; doneHref: string; hint: string; verify?: VerifyProps; commentLabel?: string }) {
  return (
    <ActionForm action={taskActionAction} doneHref={doneHref}>
      <Hiddens h={{ ...hidden, action }} />
      <CommentField id="bd-reason" name="reason" label={commentLabel ?? "Recommendation and supporting comments"} hint={hint} minLength={10} />
      {visitRequired && (
        <div className="field">
          <label htmlFor="bd-visit">
            Management visit comments<span className="req" aria-hidden="true"> *</span>
          </label>
          <textarea id="bd-visit" name="visitComments" rows={3} required minLength={20} />
          <span className="hint">Required for this product and profile: what you observed at the visit or how you validated it.</span>
        </div>
      )}
      {rmPhotoRequired && (
        <label className="check">
          <input type="checkbox" name="rmPhotoConfirmed" />
          <span>I have looked at the business photographs and one clearly shows the Relationship Manager with the business. (Your confirmation; the system does not check image content.)</span>
        </label>
      )}
      <div>{verify ? <VerifyButton verify={verify} label={label} /> : <SubmitButton>{label}</SubmitButton>}</div>
    </ActionForm>
  );
}

export function FinalAssessmentForm({
  applicationId,
  defaults,
  verified,
}: {
  applicationId: string;
  defaults: { incomeBasis: string; annualInflow?: string; fromAnnual?: boolean; recognitionPercent?: string; principal: string; tenor: string; statementFrom: string; statementTo: string; obligations: { lender: string; monthly: string }[]; denominatorLabel: string; capApplies: boolean; turnoverForCap?: string; incomeBasisNote?: string };
  /** Figures verified by Automatic Statement Analysis. The reviewer confirms them or changes them with a reason; the originals stay on the analysis. */
  verified?: { version: number; incomeBasis: string; annualInflow: string; obligations: { lender: string; monthly: string }[] | null; recommendedPrincipal: string; testData: boolean; note: string; statementFrom: string; statementTo: string } | null;
}) {
  const v = verified ?? null;
  const [income, setIncome] = useState(v ? v.incomeBasis : defaults.incomeBasis);
  const [annual, setAnnual] = useState(v && defaults.fromAnnual ? v.annualInflow : defaults.annualInflow ?? "");
  const [principal, setPrincipal] = useState(defaults.principal);
  const startObl = v?.obligations ?? defaults.obligations;
  const [obl, setObl] = useState(startObl.length ? startObl : [{ lender: "", monthly: "" }]);
  const [charges, setCharges] = useState<{ label: string; amount: string }[]>([]);
  const [turnover, setTurnover] = useState(defaults.turnoverForCap ?? "");
  const [userNote, setUserNote] = useState("");
  const [departReason, setDepartReason] = useState("");
  const total = (xs: { monthly: string }[]) => xs.reduce((t, x) => t + (Number(x.monthly) || 0), 0);
  const departed = v
    ? [
        defaults.fromAnnual ? (Number(annual) !== Number(v.annualInflow) ? "annual inflow" : "") : Number(income) !== Number(v.incomeBasis) ? "income" : "",
        total(obl) !== total(v.obligations ?? defaults.obligations) ? "obligations" : "",
      ].filter(Boolean)
    : [];
  const usedRecommended = !!v?.recommendedPrincipal && Number(principal) === Number(v.recommendedPrincipal) && principal !== defaults.principal;
  const adjustmentNote = v
    ? [
        `Figures from Automatic Statement Analysis v${v.version}${v.testData ? " (TEST DATA)" : ""}.`,
        usedRecommended ? `Principal reduced to the amount supported by the verified figures.` : "",
        departed.length ? `Changed from the verified ${departed.join(" and ")}: ${departReason.trim()}` : "",
        userNote.trim(),
      ]
        .filter(Boolean)
        .join(" ")
    : userNote;
  return (
    <ActionForm action={finalAssessmentAction}>
      <input type="hidden" name="applicationId" value={applicationId} />
      <input type="hidden" name="adjustmentNote" value={adjustmentNote} />
      {v && (
        <div className={`alert ${v.testData ? "alert-warn" : "alert-info"}`} role="note">
          <span>
            {v.testData ? <strong>Test data: not a Periculum result. </strong> : null}
            Pre-filled from Automatic Statement Analysis v{v.version}. Confirm the figures, or change them and give the reason. The verified originals stay on the analysis.
            {v.recommendedPrincipal && Number(principal) !== Number(v.recommendedPrincipal) && (
              <>
                {" "}
                <button type="button" className="btn btn-sm" onClick={() => setPrincipal(v.recommendedPrincipal)}>
                  Use the supported amount (₦{Number(v.recommendedPrincipal).toLocaleString("en-NG")})
                </button>
              </>
            )}
          </span>
        </div>
      )}
      <input type="hidden" name="incomeBasis" value={defaults.fromAnnual ? "" : income} />
      <input type="hidden" name="annualInflow" value={defaults.fromAnnual ? annual : ""} />
      <input type="hidden" name="principal" value={principal} />
      <input type="hidden" name="turnoverForCap" value={turnover} />
      <div className="grid-2">
        {defaults.fromAnnual ? (
          <div className="field">
            <label htmlFor="fa-annual">Verified annual inflow</label>
            <AmountInput id="fa-annual" value={annual} onChange={setAnnual} />
            <span className="hint">Average monthly inflow = annual inflow × {defaults.recognitionPercent ?? "100"}% ÷ 12.</span>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="fa-income">{/^verified\b/i.test(defaults.denominatorLabel) ? defaults.denominatorLabel.replace(/^v/, "V") : `Verified ${defaults.denominatorLabel}`}</label>
            <AmountInput id="fa-income" value={income} onChange={setIncome} />
          </div>
        )}
        <div className="field">
          <label htmlFor="fa-note">Basis and evidence</label>
          <input id="fa-note" name="incomeBasisNote" defaultValue={v?.note ?? defaults.incomeBasisNote ?? ""} placeholder="e.g. average of 6 months' credits" />
        </div>
        <div className="field">
          <label htmlFor="fa-from">Statement period from</label>
          <input id="fa-from" name="statementFrom" type="date" defaultValue={v?.statementFrom || defaults.statementFrom} required />
        </div>
        <div className="field">
          <label htmlFor="fa-to">Statement period to</label>
          <input id="fa-to" name="statementTo" type="date" defaultValue={v?.statementTo || defaults.statementTo} required />
        </div>
        <div className="field">
          <label htmlFor="fa-principal">Principal</label>
          <AmountInput id="fa-principal" value={principal} onChange={setPrincipal} />
        </div>
        <div className="field">
          <label htmlFor="fa-tenor">Tenor (months)</label>
          <input id="fa-tenor" name="tenor" inputMode="numeric" defaultValue={defaults.tenor} />
        </div>
        {defaults.capApplies && (
          <div className="field">
            <label htmlFor="fa-turnover">Turnover for principal cap</label>
            <AmountInput id="fa-turnover" value={turnover} onChange={setTurnover} />
          </div>
        )}
      </div>
      <fieldset className="subfield">
        <legend>Existing monthly obligations (verified)</legend>
        {obl.map((o, i) => (
          <div className="row" key={i} style={{ alignItems: "end" }}>
            <div className="field" style={{ flex: 2 }}>
              <label htmlFor={`fa-l-${i}`}>Lender</label>
              <input id={`fa-l-${i}`} name="ob_lender" value={o.lender} onChange={(e) => setObl(obl.map((x, j) => (j === i ? { ...x, lender: e.target.value } : x)))} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor={`fa-m-${i}`}>Monthly</label>
              <AmountInput id={`fa-m-${i}`} value={o.monthly} onChange={(v) => setObl(obl.map((x, j) => (j === i ? { ...x, monthly: v } : x)))} />
              <input type="hidden" name="ob_monthly" value={o.monthly} />
            </div>
          </div>
        ))}
        <button type="button" className="btn btn-sm" onClick={() => setObl([...obl, { lender: "", monthly: "" }])}>
          Add obligation
        </button>
      </fieldset>
      <fieldset className="subfield">
        <legend>Applicable charges (shown separately)</legend>
        {charges.map((c, i) => (
          <div className="row" key={i} style={{ alignItems: "end" }}>
            <div className="field" style={{ flex: 2 }}>
              <label htmlFor={`fa-cl-${i}`}>Charge</label>
              <input id={`fa-cl-${i}`} name="ch_label" value={c.label} onChange={(e) => setCharges(charges.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor={`fa-ca-${i}`}>Amount</label>
              <AmountInput id={`fa-ca-${i}`} value={c.amount} onChange={(v) => setCharges(charges.map((x, j) => (j === i ? { ...x, amount: v } : x)))} />
              <input type="hidden" name="ch_amount" value={c.amount} />
            </div>
          </div>
        ))}
        <button type="button" className="btn btn-sm" onClick={() => setCharges([...charges, { label: "", amount: "" }])}>
          Add charge
        </button>
      </fieldset>
      {departed.length > 0 && (
        <div className="field">
          <label htmlFor="fa-dep">Reason for changing the verified {departed.join(" and ")}</label>
          <input id="fa-dep" name="verifiedChangeReason" value={departReason} onChange={(e) => setDepartReason(e.target.value)} required minLength={10} placeholder="Name the evidence relied on instead of the statement analysis" />
        </div>
      )}
      <div className="field">
        <label htmlFor="fa-adj">{v ? "Other notes" : "Reason for any change from the initiator’s assessment"}</label>
        <input id="fa-adj" value={userNote} onChange={(e) => setUserNote(e.target.value)} placeholder={v ? "Optional" : "Required if you change inflow, obligations, principal or tenor; name the evidence relied on"} />
      </div>
      <div>
        <SubmitButton className="btn btn-dark">Calculate and save final assessment</SubmitButton>
      </div>
    </ActionForm>
  );
}

export function OfferPackDetailsForm({ applicationId, customerAccountNumber, disbursementLedgerAccount }: { applicationId: string; customerAccountNumber: string; disbursementLedgerAccount: string }) {
  return (
    <ActionForm action={saveOfferPackDetailsAction}>
      <input type="hidden" name="applicationId" value={applicationId} />
      <p className="small muted" style={{ margin: 0 }}>The customer&apos;s account number is used for invoice confirmation before disbursement. The disbursement ledger account is where the facility is paid to the customer.</p>
      <div className="grid-2">
        <div className="field">
          <label htmlFor="opd-account">Customer account number</label>
          <input id="opd-account" name="customerAccountNumber" inputMode="numeric" pattern="\d{10}" maxLength={10} defaultValue={customerAccountNumber} required />
        </div>
        <div className="field">
          <label htmlFor="opd-ledger">Disbursement ledger account</label>
          <input id="opd-ledger" name="disbursementLedgerAccount" defaultValue={disbursementLedgerAccount} required />
        </div>
      </div>
      <div>
        <SubmitButton className="btn btn-sm">Save disbursement details</SubmitButton>
      </div>
    </ActionForm>
  );
}

export function BookFacilityForm({ hidden, principal, defaultDue, defaultLedger, doneHref, finalBooking = false }: { hidden: Hidden; principal: string; defaultDue: string; defaultLedger?: string; doneHref: string; finalBooking?: boolean }) {
  const [amount, setAmount] = useState(principal);
  return (
    <ActionForm action={taskActionAction} doneHref={doneHref}>
      <Hiddens h={{ ...hidden, action: finalBooking ? "INITIATE_BOOKING" : "BOOK_FACILITY", principal: amount }} />
      <p className="small muted" style={{ margin: 0 }}>
        {finalBooking
          ? "Initiate the final booking in Core Banking, then record its instructions here. Disbursement Officer 2 approves it with the booking confirmation; this is not a second disbursement."
          : "Confirm that core banking has booked the facility and disbursed the funds to the customer's ledger account. This records the disbursement; it does not trigger any funds transfer from ARAF."}
      </p>
      <div className="field">
        <label htmlFor="bk-ref">Core banking facility reference</label>
        <input id="bk-ref" name="bookingRef" required />
      </div>
      <div className="field">
        <label htmlFor="bk-amt">Principal booked (must equal the approved principal)</label>
        <AmountInput id="bk-amt" value={amount} onChange={setAmount} />
      </div>
      <div className="field">
        <label htmlFor="bk-due">First repayment date</label>
        <input id="bk-due" name="firstDueDate" type="date" defaultValue={defaultDue} required />
      </div>
      <fieldset className="subfield">
        <legend>Booking details</legend>
        <div className="grid-2">
          <div className="field"><label htmlFor="bk-branch">Branch name</label><input id="bk-branch" name="branchName" required /></div>
          <div className="field"><label htmlFor="bk-branch-code">Branch code</label><input id="bk-branch-code" name="branchCode" required /></div>
          <div className="field"><label htmlFor="bk-rm">RM name</label><input id="bk-rm" name="rmName" required /></div>
          <div className="field"><label htmlFor="bk-dao">DAO code</label><input id="bk-dao" name="daoCode" required /></div>
          <div className="field"><label htmlFor="bk-ledger">Disbursement ledger account</label><input id="bk-ledger" name="disbursementLedgerAccount" defaultValue={defaultLedger ?? ""} required /></div>
          <div className="field"><label htmlFor="bk-ledger-no">Account number (current &amp; active)</label><input id="bk-ledger-no" name="ledgerAccountNumber" inputMode="numeric" required /></div>
          <div className="field">
            <label htmlFor="bk-method">Repayment method</label>
            <select id="bk-method" name="repaymentMethod" defaultValue="MONTHLY">
              <option value="MONTHLY">Monthly</option>
              <option value="QUARTERLY">Quarterly</option>
              <option value="WEEKLY">Weekly</option>
            </select>
          </div>
        </div>
      </fieldset>
      {finalBooking && (
        <div className="field">
          <label htmlFor="bk-remarks">Remarks (optional)</label>
          <textarea id="bk-remarks" name="remarks" rows={2} />
        </div>
      )}
      <div>
        <SubmitButton>{finalBooking ? "Initiate final booking" : "Book facility"}</SubmitButton>
      </div>
    </ActionForm>
  );
}

export interface StepField {
  name: string;
  label: string;
  type?: "text" | "date" | "textarea" | "amount";
  required?: boolean;
  defaultValue?: string;
  hint?: string;
  minLength?: number;
}

/**
 * One two-level disbursement step: fields recorded from the bank's systems, optional checklist that must be
 * ticked, and a single submit. The server checks everything again.
 */
export function DisbursementStepForm({ hidden, action, submitLabel, fields, checklist = [], disabled, disabledReason, doneHref, intro }: { hidden: Hidden; action: string; submitLabel: string; fields: StepField[]; checklist?: string[]; disabled?: boolean; disabledReason?: string; doneHref: string; intro?: string }) {
  const [ticks, setTicks] = useState<boolean[]>(checklist.map(() => false));
  const [amounts, setAmounts] = useState<Record<string, string>>(Object.fromEntries(fields.filter((f) => f.type === "amount").map((f) => [f.name, f.defaultValue ?? ""])));
  const ready = !disabled && ticks.every(Boolean);
  return (
    <ActionForm action={taskActionAction} doneHref={doneHref}>
      <Hiddens h={{ ...hidden, action, ...amounts }} />
      {intro && <p className="small muted" style={{ margin: 0 }}>{intro}</p>}
      {fields.length > 0 && (
        <div className="grid-2">
          {fields.map((f) => (
            <div key={f.name} className="field" style={f.type === "textarea" ? { gridColumn: "1 / -1" } : undefined}>
              <label htmlFor={`ds-${f.name}`}>
                {f.label}
                {f.required && <span className="req" aria-hidden="true"> *</span>}
              </label>
              {f.type === "textarea" ? (
                <textarea id={`ds-${f.name}`} name={f.name} rows={3} required={f.required} minLength={f.minLength} defaultValue={f.defaultValue} />
              ) : f.type === "amount" ? (
                <AmountInput id={`ds-${f.name}`} value={amounts[f.name] ?? ""} onChange={(v) => setAmounts((a) => ({ ...a, [f.name]: v }))} />
              ) : (
                <input id={`ds-${f.name}`} name={f.name} type={f.type === "date" ? "date" : "text"} required={f.required} defaultValue={f.defaultValue} />
              )}
              {f.hint && <span className="small muted">{f.hint}</span>}
            </div>
          ))}
        </div>
      )}
      {checklist.length > 0 && (
        <fieldset className="subfield">
          <legend>Verification checklist</legend>
          {checklist.map((c, i) => (
            <label key={c} className="toggle">
              <input type="checkbox" checked={ticks[i]} onChange={(e) => setTicks((t) => t.map((x, j) => (j === i ? e.target.checked : x)))} />
              {c}
            </label>
          ))}
        </fieldset>
      )}
      {disabled && disabledReason && <p className="blocked" style={{ margin: 0 }}>{disabledReason}</p>}
      <div>
        <SubmitButton disabled={!ready}>{submitLabel}</SubmitButton>
      </div>
    </ActionForm>
  );
}

export function PaymentEventForm({ applicationId, evidence, principal }: { applicationId: string; evidence: { id: string; label: string }[]; principal: string }) {
  const [amount, setAmount] = useState(principal);
  const [type, setType] = useState("CONFIRMED");
  return (
    <ActionForm action={paymentEventAction} resetOnSuccess>
      <input type="hidden" name="applicationId" value={applicationId} />
      <input type="hidden" name="amount" value={amount} />
      <div className="grid-2">
        <div className="field">
          <label htmlFor="pe-type">Outcome</label>
          <select id="pe-type" name="eventType" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="INITIATED">Initiated (outcome not yet known)</option>
            <option value="CONFIRMED">Confirmed (with evidence)</option>
            <option value="FAILED">Failed</option>
            <option value="REVERSED">Reversed</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="pe-ref">Payment reference</label>
          <input id="pe-ref" name="paymentRef" required />
        </div>
        <div className="field">
          <label htmlFor="pe-amt">Amount</label>
          <AmountInput id="pe-amt" value={amount} onChange={setAmount} />
        </div>
        <div className="field">
          <label htmlFor="pe-date">Value date</label>
          <input id="pe-date" name="valueDate" type="date" />
        </div>
      </div>
      <fieldset className="subfield">
        <legend>Evidence (payment advice / statement)</legend>
        {evidence.length === 0 && <p className="small muted" style={{ margin: 0 }}>Upload the payment evidence first.</p>}
        {evidence.map((e) => (
          <label key={e.id} className="check">
            <input type="checkbox" name="evidence" value={e.id} />
            {e.label}
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor="pe-note">Note</label>
        <input id="pe-note" name="note" />
      </div>
      <div>
        <SubmitButton className="btn btn-dark">Record payment outcome</SubmitButton>
      </div>
    </ActionForm>
  );
}

export function FulfilmentForm({ applicationId, kind, label, evidence }: { applicationId: string; kind: string; label: string; evidence: { id: string; label: string }[] }) {
  return (
    <ActionForm action={fulfilmentTaskAction}>
      <input type="hidden" name="applicationId" value={applicationId} />
      <input type="hidden" name="kind" value={kind} />
      <div className="field">
        <label htmlFor={`ff-${kind}`}>{label}: what was done</label>
        <input id={`ff-${kind}`} name="note" placeholder={kind === "POS_DEPLOYMENT" ? "POS terminal ID and deployment date" : "Delivery note / handover reference"} required />
      </div>
      {evidence.map((e) => (
        <label key={e.id} className="check">
          <input type="checkbox" name="evidence" value={e.id} />
          {e.label}
        </label>
      ))}
      <div>
        <SubmitButton className="btn btn-sm btn-dark" disabled={!evidence.length}>
          Mark {label.toLowerCase()} complete
        </SubmitButton>
      </div>
    </ActionForm>
  );
}

export function DocReview({ documentId }: { documentId: string }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setOpen(true)}>
        Review…
      </button>
    );
  return (
    <ActionForm action={reviewDocumentAction} className="row">
      <input type="hidden" name="documentId" value={documentId} />
      <input name="reason" placeholder="Reason (required to reject)" aria-label="Reason" />
      <SubmitButton className="btn btn-sm btn-danger" name="decision" value="REJECTED">
        Reject
      </SubmitButton>
      <SubmitButton className="btn btn-sm" name="decision" value="ACCEPTED">
        Accept
      </SubmitButton>
    </ActionForm>
  );
}

export function ReasonForm({ kind, hidden, label, danger, help }: { kind: "withdraw" | "suspend" | "resume" | "conclude"; hidden: Hidden; label: string; danger?: boolean; help?: string }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className={`btn btn-sm ${danger ? "btn-danger" : ""}`} onClick={() => setOpen(true)}>
        {label}…
      </button>
    );
  return (
    <ActionForm action={kind === "withdraw" ? withdrawAction : kind === "conclude" ? concludeTransactionAction : suspensionAction}>
      <Hiddens h={{ ...hidden, ...(kind === "withdraw" || kind === "conclude" ? {} : { mode: kind }) }} />
      {help ? <p className="small muted" style={{ margin: 0 }}>{help}</p> : null}
      <div className="field">
        <label htmlFor={`rf-${kind}`}>{kind === "conclude" ? "Note for the record" : `${label}: reason`}</label>
        <textarea id={`rf-${kind}`} name="reason" required minLength={5} rows={2} />
      </div>
      <div className="row">
        <SubmitButton className={`btn btn-sm ${danger ? "btn-danger" : "btn-dark"}`}>Confirm</SubmitButton>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </ActionForm>
  );
}

export function ExceptionDecision({ exceptionId }: { exceptionId: string }) {
  return (
    <ActionForm action={decideExceptionAction}>
      <input type="hidden" name="exceptionId" value={exceptionId} />
      <div className="field">
        <label htmlFor={`exd-${exceptionId}`}>Decision basis</label>
        <textarea id={`exd-${exceptionId}`} name="note" rows={2} required minLength={5} />
      </div>
      <div className="row">
        <SubmitButton className="btn btn-sm btn-primary" name="decision" value="APPROVE">
          Approve exception
        </SubmitButton>
        <SubmitButton className="btn btn-sm btn-danger" name="decision" value="DECLINE">
          Decline
        </SubmitButton>
      </div>
    </ActionForm>
  );
}

export function ServicingForms({ facilityId, evidence, canClose, restructurePending, decisionOnly = false }: { facilityId: string; evidence: { id: string; label: string }[]; canClose: boolean; restructurePending: { id: string; note: string; canDecide: boolean }[]; decisionOnly?: boolean }) {
  const [amount, setAmount] = useState("");
  return (
    <div className="stack">
      {!decisionOnly && (<>
      <ActionForm action={repaymentAction} resetOnSuccess>
        <input type="hidden" name="facilityId" value={facilityId} />
        <input type="hidden" name="amount" value={amount} />
        <strong className="small">Record repayment</strong>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="rp-type">Type</label>
            <select id="rp-type" name="eventType">
              <option value="RECEIVED">Received</option>
              <option value="REVERSED">Reversal</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="rp-ref">Reference</label>
            <input id="rp-ref" name="reference" required />
          </div>
          <div className="field">
            <label htmlFor="rp-amt">Amount</label>
            <AmountInput id="rp-amt" value={amount} onChange={setAmount} />
          </div>
          <div className="field">
            <label htmlFor="rp-date">Value date</label>
            <input id="rp-date" name="valueDate" type="date" required />
          </div>
        </div>
        {evidence.map((e) => (
          <label key={e.id} className="check">
            <input type="checkbox" name="evidence" value={e.id} />
            {e.label}
          </label>
        ))}
        <div>
          <SubmitButton className="btn btn-sm btn-dark">Record</SubmitButton>
        </div>
      </ActionForm>
      <ActionForm action={servicingAction} resetOnSuccess>
        <input type="hidden" name="facilityId" value={facilityId} />
        <strong className="small">Arrears follow-up, recovery or restructuring</strong>
        <div className="field">
          <label htmlFor="sv-kind">Type</label>
          <select id="sv-kind" name="kind">
            <option value="ARREARS_FOLLOW_UP">Arrears follow-up</option>
            <option value="RECOVERY_NOTE">Recovery note</option>
            <option value="RESTRUCTURE_REQUEST">Restructuring request</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="sv-note">Details</label>
          <textarea id="sv-note" name="note" rows={2} required />
        </div>
        <div className="field">
          <label htmlFor="sv-terms">Proposed terms (restructuring only)</label>
          <input id="sv-terms" name="proposedTerms" />
        </div>
        <div>
          <SubmitButton className="btn btn-sm">Save</SubmitButton>
        </div>
      </ActionForm>
      </>)}
      {restructurePending.map((r) => (
        <div key={r.id} className="summary-box small">
          Restructure requested: {r.note}
          {r.canDecide && (
            <ActionForm action={restructureDecisionAction}>
              <input type="hidden" name="actionId" value={r.id} />
              <input name="note" aria-label="Decision note" placeholder="Decision note" required />
              <div className="row">
                <SubmitButton className="btn btn-sm btn-primary" name="decision" value="APPROVE">Approve</SubmitButton>
                <SubmitButton className="btn btn-sm btn-danger" name="decision" value="DECLINE">Decline</SubmitButton>
              </div>
            </ActionForm>
          )}
        </div>
      ))}
      {canClose && (
        <ActionForm action={closeFacilityAction}>
          <input type="hidden" name="facilityId" value={facilityId} />
          <SubmitButton className="btn btn-sm btn-primary">Close settled facility</SubmitButton>
        </ActionForm>
      )}
    </div>
  );
}

/** Submit the offer pack after confirming the structure's contractual steps were completed in order. */
export function ContractSubmit({ hidden, doneHref, disabled }: { hidden: Hidden; doneHref: string; disabled: boolean }) {
  return (
    <ActionForm action={taskActionAction} doneHref={doneHref}>
      <Hiddens h={{ ...hidden, action: "SUBMIT_PACK" }} />
      <label className="check">
        <input type="checkbox" name="contractStepsConfirmed" />
        <span>I confirm the contractual steps above were completed in order and the evidence is uploaded.</span>
      </label>
      <div>
        <SubmitButton disabled={disabled}>Submit pack to Disbursement Officer 1</SubmitButton>
      </div>
    </ActionForm>
  );
}

/**
 * Credit approver: propose a lower amount with a reason. The request goes to the RM to confirm with the customer,
 * then comes back to you. Never higher than the current approved amount.
 */
export function ProposeAmountForm({ hidden, doneHref, currentKobo, beforeCredit = false }: { hidden: Hidden; doneHref: string; currentKobo: number; beforeCredit?: boolean }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  if (!open)
    return (
      <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
        Propose a lower amount…
      </button>
    );
  return (
    <ActionForm action={taskActionAction} doneHref={doneHref}>
      {(st) => (
        <div className="subpanel" style={{ marginTop: 0 }}>
          <h3>Propose a lower amount</h3>
          <Hiddens h={{ ...hidden, action: "PROPOSE_AMOUNT" }} />
          <input type="hidden" name="proposedAmount" value={amount} />
          <p className="small muted" style={{ marginTop: 0 }}>
            {beforeCredit
              ? <>Amount for review {(currentKobo / 100).toLocaleString("en-NG", { style: "currency", currency: "NGN" })}. The new amount must be lower, never higher. The RM confirms with the customer before the request comes back to you, and the CX reviewer cannot assess more than it.</>
              : <>Current approved amount {(currentKobo / 100).toLocaleString("en-NG", { style: "currency", currency: "NGN" })}. ARAF recalculates the repayment and DSR at the new amount; the RM confirms with the customer before the request comes back to you.</>}
          </p>
          <div className="field">
            <label htmlFor="pa-amount">Proposed amount</label>
            <AmountInput id="pa-amount" value={amount} onChange={setAmount} max={currentKobo - 1} invalid={!!st.fields?.proposedAmount} />
            {st.fields?.proposedAmount && <p className="err">{st.fields.proposedAmount}</p>}
          </div>
          <div className="field">
            <label htmlFor="pa-reason">Reason</label>
            <textarea id="pa-reason" name="reason" rows={3} required minLength={10} placeholder="e.g. The customer has a pending facility of ₦30m with another bank (CRMS)." aria-invalid={!!st.fields?.reason} />
            {st.fields?.reason && <p className="err">{st.fields.reason}</p>}
          </div>
          <div className="row">
            <SubmitButton className="btn btn-primary">Send to the RM</SubmitButton>
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </ActionForm>
  );
}

/** RM: accept the proposed amount, or decline it with the customer's reason. */
export function AmountDecisionForm({ hidden, doneHref, toLabel }: { hidden: Hidden; doneHref: string; toLabel: string }) {
  const [declining, setDeclining] = useState(false);
  return (
    <div className="stack">
      {!declining && (
        <ActionForm action={taskActionAction} doneHref={doneHref}>
          <Hiddens h={{ ...hidden, action: "ACCEPT_AMOUNT" }} />
          <div className="field">
            <label htmlFor="am-note">Note (optional)</label>
            <input id="am-note" name="reason" placeholder="e.g. Customer agreed by phone on 3 Dec" />
          </div>
          <div className="row">
            <SubmitButton className="btn btn-primary">Customer accepts {toLabel}</SubmitButton>
            <button type="button" className="btn btn-danger" onClick={() => setDeclining(true)}>
              Customer declines…
            </button>
          </div>
        </ActionForm>
      )}
      {declining && (
        <ActionForm action={taskActionAction} doneHref={doneHref}>
          <Hiddens h={{ ...hidden, action: "DECLINE_AMOUNT" }} />
          <div className="field">
            <label htmlFor="am-dec">Why the customer declines</label>
            <textarea id="am-dec" name="reason" rows={2} required minLength={3} />
          </div>
          <div className="row">
            <SubmitButton className="btn btn-danger">Decline {toLabel}</SubmitButton>
            <button type="button" className="btn btn-ghost" onClick={() => setDeclining(false)}>
              Back
            </button>
          </div>
        </ActionForm>
      )}
    </div>
  );
}
