/* eslint-disable @next/next/no-img-element */
import type { Metadata } from "next";
import { baseCtx } from "../../_lib/auth";
import { customerPackView } from "@/server/domain/customer-pack";
import { DomainError } from "@/server/errors";
import { SignOffer, SubmitPack, UploadSigned } from "./PackClient";
import css from "./pack.module.css";

export const metadata: Metadata = { title: "Your offer documents", robots: { index: false, follow: false }, referrer: "no-referrer" };
export const dynamic = "force-dynamic";

/** Customer page (no sign-in): download the offer pack, upload signed copies and submit them to the bank. */
export default async function CustomerPack({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  let v: Awaited<ReturnType<typeof customerPackView>> = null;
  let blocked: string | null = null;
  try {
    v = await customerPackView(await baseCtx(), token);
  } catch (e) {
    blocked = e instanceof DomainError ? e.message : "This page is not available right now.";
  }
  const allSigned = !!v && v.items.length > 0 && v.items.every((i) => i.signed);
  return (
    <div className={css.page}>
      <main className={css.card}>
        <header className={css.head}>
          <img src="/images/landing/alternative-bank-logo-light.png" alt="The Alternative Bank" className={css.logo} />
        </header>
        {!v ? (
          <section className={css.section}>
            <h1>This link is not valid</h1>
            <p className={css.muted}>{blocked ?? "Please check the link in your e-mail, or contact your Relationship Manager."}</p>
          </section>
        ) : (
          <>
            <section className={css.section}>
              <p className={css.eyebrow}>
                {v.product} · {v.ref}
              </p>
              <h1>Hello {v.firstName}, your offer is ready</h1>
              {v.submittedAt ? (
                <p className={css.done}>Thank you. You submitted your signed documents. Your Relationship Manager will be in touch.</p>
              ) : v.open ? (
                <ol className={css.steps}>
                  <li>Read the offer letter and sign it online, or download it, sign and upload it.</li>
                  <li>Download the other documents and read them carefully.</li>
                  <li>Sign where indicated (the GSI form needs a passport photograph and a witness).</li>
                  <li>Upload a clear scan or photo of each signed document, then click Submit.</li>
                </ol>
              ) : (
                <p className={css.muted}>{v.closedReason}</p>
              )}
            </section>
            <ul className={css.docs}>
              {v.items.map((i) => (
                <li key={i.kind} className={css.doc}>
                  <div className={css.docMain}>
                    <span className={`${css.dot} ${i.signed ? css.dotOk : ""}`} aria-hidden="true">
                      {i.signed ? "✓" : ""}
                    </span>
                    <div>
                      <b>{i.label}</b>
                      <span className={css.muted}>{i.signed ? `Signed copy uploaded: ${i.signed.filename}${i.signed.scan === "QUARANTINED" ? " (checking…)" : ""}` : "Not signed yet"}</span>
                    </div>
                  </div>
                  <div className={css.docActs}>
                    <a className={css.dl} href={`/c/${token}/file/${i.documentId}`}>
                      Download
                    </a>
                    {v.open && !v.submittedAt && <UploadSigned token={token} kind={i.kind} label={i.label} done={!!i.signed} />}
                  </div>
                  {i.signOnline && <SignOffer token={token} documentId={i.documentId} />}
                </li>
              ))}
            </ul>
            {v.open && !v.submittedAt && <SubmitPack token={token} ready={allSigned} />}
            <footer className={css.foot}>
              {v.rm ? (
                <>
                  Questions? Contact your Relationship Manager, {v.rm.name} ({v.rm.email}). You can also hand the signed documents to them.
                </>
              ) : (
                <>Questions? Contact your Relationship Manager.</>
              )}
              <br />
              This page is personal to you. Do not share the link.
            </footer>
          </>
        )}
      </main>
    </div>
  );
}
