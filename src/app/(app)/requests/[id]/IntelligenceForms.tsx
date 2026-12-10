"use client";
import { useState } from "react";
import { ActionForm, SubmitButton } from "@/components/forms";
import { decideExceptionAction, justifyAction, requestExceptionAction } from "./intelligence-actions";

export function JustifyForm({ appId, items }: { appId: string; items: { key: string; title: string; detail: string }[] }) {
  return (
    <ActionForm action={justifyAction} className="stack">
      {(st) => (
        <>
          <input type="hidden" name="appId" value={appId} />
          {items.map((i) => (
            <div className="ir-item" key={i.key}>
              <b>{i.title}</b>
              <span>{i.detail}</span>
              <div className="field" style={{ margin: "10px 0 0" }}>
                <label htmlFor={`j-${i.key}`}>Your justification</label>
                <textarea id={`j-${i.key}`} name={`j:${i.key}`} rows={3} required minLength={20} placeholder="At least 20 characters" />
                {st.fields?.[`j:${i.key}`] && <span className="err">{st.fields[`j:${i.key}`]}</span>}
              </div>
            </div>
          ))}
          <div>
            <SubmitButton className="btn btn-dark">Send justification</SubmitButton>
          </div>
        </>
      )}
    </ActionForm>
  );
}

export function RequestExceptionForm({ appId }: { appId: string }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="btn btn-ghost" onClick={() => setOpen(true)}>
        Ask the Unit Head for an exception
      </button>
    );
  return (
    <ActionForm action={requestExceptionAction} className="stack">
      {(st) => (
        <>
          <input type="hidden" name="appId" value={appId} />
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="ir-ex-reason">Why should the Unit Head accept these points?</label>
            <textarea id="ir-ex-reason" name="reason" rows={3} required minLength={20} placeholder="At least 20 characters" />
            {st.fields?.reason && <span className="err">{st.fields.reason}</span>}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <SubmitButton className="btn btn-dark">Send to the Unit Head</SubmitButton>
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
    </ActionForm>
  );
}

export function DecideExceptionForm({ appId, exceptionId }: { appId: string; exceptionId: string }) {
  return (
    <ActionForm action={decideExceptionAction} className="stack">
      {(st) => (
        <>
          <input type="hidden" name="appId" value={appId} />
          <input type="hidden" name="exceptionId" value={exceptionId} />
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor="ir-ex-note">Your reason</label>
            <textarea id="ir-ex-note" name="note" rows={2} required minLength={5} />
            {st.fields?.note && <span className="err">{st.fields.note}</span>}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <SubmitButton className="btn btn-dark" name="decision" value="approve">
              Approve exception
            </SubmitButton>
            <SubmitButton className="btn btn-ghost" name="decision" value="decline">
              Decline
            </SubmitButton>
          </div>
        </>
      )}
    </ActionForm>
  );
}
