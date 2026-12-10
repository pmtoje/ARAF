"use client";
import { useActionState, useRef, useState } from "react";
import { customerSignAction, customerSubmitAction, customerUploadAction, type CustomerActionState } from "./actions";
import { SignaturePad } from "@/components/SignaturePad";
import css from "./pack.module.css";

export function UploadSigned({ token, kind, label, done }: { token: string; kind: string; label: string; done: boolean }) {
  const [st, action, pending] = useActionState<CustomerActionState, FormData>(customerUploadAction, {});
  const ref = useRef<HTMLFormElement>(null);
  return (
    <form ref={ref} action={action} className={css.upload}>
      <input type="hidden" name="token" value={token} />
      <input type="hidden" name="kind" value={kind} />
      <label className={css.fileBtn}>
        <input type="file" name="file" accept=".pdf,.jpg,.jpeg,.png" aria-label={`Signed ${label}`} onChange={() => ref.current?.requestSubmit()} disabled={pending} />
        <span>{pending ? "Uploading…" : done ? "Replace signed copy" : "Upload signed copy"}</span>
      </label>
      {st.error && (
        <p className={css.err} role="alert">
          {st.error}
        </p>
      )}
    </form>
  );
}

export function SubmitPack({ token, ready }: { token: string; ready: boolean }) {
  const [st, action, pending] = useActionState<CustomerActionState, FormData>(customerSubmitAction, {});
  return (
    <form action={action} className={css.submitRow}>
      <input type="hidden" name="token" value={token} />
      <button className={css.submit} disabled={!ready || pending}>
        {pending ? "Submitting…" : "Submit signed documents"}
      </button>
      {!ready && <p className={css.hint}>Upload a signed copy of every document to submit.</p>}
      {st.error && (
        <p className={css.err} role="alert">
          {st.error}
        </p>
      )}
    </form>
  );
}

/** Sign the offer letter online: read it, confirm acceptance and sign. The letter itself cannot be edited. */
export function SignOffer({ token, documentId }: { token: string; documentId: string }) {
  const [st, action, pending] = useActionState<CustomerActionState, FormData>(customerSignAction, {});
  const [open, setOpen] = useState(false);
  const [png, setPng] = useState<string | null>(null);
  const [accept, setAccept] = useState(false);
  if (!open)
    return (
      <button type="button" className={css.signBtn} onClick={() => setOpen(true)}>
        Read and sign online
      </button>
    );
  return (
    <form action={action} className={css.sign}>
      <input type="hidden" name="token" value={token} />
      <input type="hidden" name="signature" value={png ?? ""} />
      <iframe className={css.letter} title="Your offer letter" src={`/c/${token}/file/${documentId}?view=1`} sandbox="" />
      <label className={css.accept}>
        <input type="checkbox" name="accept" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> I have read this offer letter and I accept its terms and conditions.
      </label>
      <p className={css.hint}>Sign below. Your signature and today&apos;s date are placed in the letter&apos;s signature area; nothing else in the letter changes.</p>
      <SignaturePad onChange={setPng} />
      <button className={css.submit} disabled={!png || !accept || pending}>
        {pending ? "Signing…" : "Sign the offer letter"}
      </button>
      {st.error && (
        <p className={css.err} role="alert">
          {st.error}
        </p>
      )}
    </form>
  );
}
