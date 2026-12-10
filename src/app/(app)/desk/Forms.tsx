"use client";
import { useState } from "react";
import { ActionForm, SubmitButton } from "@/components/forms";
import { crmsAction, deskTaskAction, invoiceAction, remindRmAction } from "./actions";

/** One-click desk decision (Send to Disbursement Officer 1 / Verified: send for final booking). */
export function DeskDecision({ taskId, action, label, disabled }: { taskId: string; action: "CLEAR_PACK" | "VERIFY_DOCUMENTS"; label: string; disabled?: boolean }) {
  const [key] = useState(() => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now())));
  if (disabled)
    return (
      <button type="button" className="dk-go" disabled>
        {label}
      </button>
    );
  return (
    <ActionForm action={deskTaskAction} className="dk-inline">
      <input type="hidden" name="taskId" value={taskId} />
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name="key" value={key} />
      <SubmitButton className="dk-go">{label}</SubmitButton>
    </ActionForm>
  );
}

/** Invoice confirmation: who was called and what they confirmed; for N20m and above, the email too. */
export function InvoiceForm({ appId, needsEmail }: { appId: string; needsEmail: boolean }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="dk-ghost" onClick={() => setOpen(true)}>
        {needsEmail ? "Log call and email" : "Log call"}
      </button>
    );
  return (
    <ActionForm action={invoiceAction} className="stack">
      {(st) => (
        <>
          <input type="hidden" name="appId" value={appId} />
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor={`inv-${appId}`}>Who you spoke to and what they confirmed</label>
            <textarea id={`inv-${appId}`} name="remarks" rows={2} required minLength={10} />
            {st.fields?.remarks && <span className="err">{st.fields.remarks}</span>}
          </div>
          {needsEmail && (
            <label className="row" style={{ gap: 8, alignItems: "center", fontSize: 13.5 }}>
              <input type="checkbox" name="emailed" /> I also emailed the vendor and have their reply
            </label>
          )}
          {st.fields?.emailed && <span className="err">{st.fields.emailed}</span>}
          <div className="row" style={{ gap: 8 }}>
            <SubmitButton className="dk-go dk-dark">Record</SubmitButton>
            <button type="button" className="dk-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
    </ActionForm>
  );
}

export function CrmsButton({ appId }: { appId: string }) {
  return (
    <ActionForm action={crmsAction} className="dk-inline">
      <input type="hidden" name="appId" value={appId} />
      <SubmitButton className="dk-ghost">Record</SubmitButton>
    </ActionForm>
  );
}

export function RemindRmButton({ appId }: { appId: string }) {
  return (
    <ActionForm action={remindRmAction} className="dk-inline">
      <input type="hidden" name="appId" value={appId} />
      <SubmitButton className="dk-ghost">Email RM</SubmitButton>
    </ActionForm>
  );
}
