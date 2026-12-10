import { FileDown, FileCheck2, Hourglass, PenLine } from "lucide-react";
import Link from "next/link";
import { db } from "@/server/db";
import { formatLagos } from "@/server/time";
import { closingStatus } from "@/server/domain/closing-docs";
import { checklistStatus } from "@/server/domain/closing-checklist";
import { IC_STATUS_LABELS, icForApplication } from "@/server/domain/invoice-confirmation";
import { RepaymentAccountForm } from "./RepaymentAccountForm";
import { ClosingConfirmations } from "./ClosingConfirmations";
import { OfferIssuance } from "./OfferIssuance";

const ic = { className: "icon", "aria-hidden": true } as const;

/** Offer letter, GSI mandate and Remita set-up sheet prepared by ARAF after final approval. */
export async function ClosingDocuments({ appId, canEdit, canSign = false, link, viewerId }: { appId: string; canEdit: boolean; canSign?: boolean; link: (id: string, m: "view" | "download") => string; viewerId?: string }) {
  const st = await closingStatus(db, appId);
  if (!st) return null;
  const banks = canEdit ? (await db.query<{ name: string }>("SELECT name FROM financial_institutions ORDER BY name")).rows.map((r) => r.name) : [];
  const needsAccount = st.items.some((i) => i.state === "NEEDS_ACCOUNT");
  const conf = (await icForApplication(db, appId))[0] ?? null;
  const emailOn = !!(await db.query("SELECT customer_email_enabled FROM document_settings WHERE id = 1")).rows[0]?.customer_email_enabled;
  const app = (await db.query("SELECT id, workflow, product_code, customer_profile, stage, initiator_id FROM applications WHERE id = $1", [appId])).rows[0];
  const all = await checklistStatus(db, app);
  const checklist = all.filter((c) => !c.confirmation);
  const confirmations = all
    .filter((c) => c.confirmation)
    .map((c) => ({ code: c.code, label: c.label, text: c.confirmation!.text, required: c.required, by: c.confirmation!.by, at: c.confirmation!.at ? formatLagos(c.confirmation!.at) : null }));
  // The initiator ticks these in their action panel; this card shows the status to everyone.
  void viewerId;
  // The customer's online link: opened, and whether they submitted the signed copies.
  const cl = (await db.query<{ created_at: Date; first_opened_at: Date | null; submitted_at: Date | null; expires_at: Date }>("SELECT created_at, first_opened_at, submitted_at, expires_at FROM customer_pack_links WHERE application_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1", [appId])).rows[0] ?? null;
  return (
    <section className="card" id="closing-documents" aria-labelledby="cd-h">
      <p className="eyebrow">After final approval</p>
      <h2 id="cd-h" style={{ marginBottom: 4 }}>Closing documents</h2>
      <p className="small muted" style={{ marginTop: 0 }}>
        Prefilled from the approved request.{" "}
        {emailOn ? "They are also e-mailed to the customer (copied to you) once all are ready. " : "If the customer is with you, they can sign on your tablet; otherwise download, have them signed on paper and "}
        {emailOn ? "The customer can sign and return them through the link in that e-mail; you can also upload the signed copies in Documents on their behalf." : "upload the signed copies in Documents."}
      </p>
      {cl && (
        <p className={`alert ${cl.submitted_at ? "alert-success" : "alert-info"}`} role="status" style={{ margin: "0 0 10px" }}>
          <span>
            {cl.submitted_at
              ? `Returned by the customer online ${formatLagos(cl.submitted_at)}: the signed copies are in Documents. Check them and continue the pack.`
              : cl.first_opened_at
                ? `The customer opened their link ${formatLagos(cl.first_opened_at)} but has not submitted yet. Link valid until ${formatLagos(cl.expires_at)}.`
                : `Link sent to the customer ${formatLagos(cl.created_at)}; not opened yet. If they did not get it, download the documents and upload the signed copies for them.`}
          </span>
        </p>
      )}
      <OfferIssuance appId={appId} canResend={canEdit || (!!viewerId && viewerId === app.initiator_id)} />
      <ul className="closing-list">
        {st.items.map((i) => (
          <li key={i.kind}>
            <span className="closing-ico">{i.state === "READY" ? <FileCheck2 {...ic} /> : i.state === "PREPARING" ? <Hourglass {...ic} /> : <PenLine {...ic} />}</span>
            <span className="closing-body">
              <strong>{i.label}</strong>
              {i.note && <span className="small muted">{i.note}</span>}
              {i.sentAt && <span className="small muted">E-mailed to the customer {formatLagos(i.sentAt)}</span>}
            </span>
            {i.documentId ? (
              <span className="closing-links">
                <a className="btn btn-sm" href={link(i.documentId, "view")} target="_blank" rel="noopener noreferrer">
                  View
                </a>
                <a className="btn btn-sm btn-primary" href={link(i.documentId, "download")}>
                  <FileDown {...ic} /> Download
                </a>
                {canSign && (
                  <Link className="btn btn-sm" href={`/requests/${appId}/sign/${i.documentId}`}>
                    <PenLine {...ic} /> Sign on tablet
                  </Link>
                )}
              </span>
            ) : (
              <span className={`badge ${i.state === "PREPARING" ? "" : "badge-warn"}`}>{i.state === "PREPARING" ? "Being prepared" : i.state === "NEEDS_ACCOUNT" ? "Needs account" : "Manual form"}</span>
            )}
          </li>
        ))}
      </ul>
      <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Closing checklist</h3>
      <ul className="checklist small">
        {checklist.map((c) => (
          <li key={c.code} className={c.onFile ? "ok" : c.required ? "todo" : "opt"}>
            <span aria-hidden="true">{c.onFile ? "✓" : c.required ? "○" : "–"}</span> {c.label}
            {!c.required && <span className="muted"> (optional)</span>}
            <span className="sr-only">{c.onFile ? " — on file" : " — not yet uploaded"}</span>
          </li>
        ))}
      </ul>
      <ClosingConfirmations applicationId={appId} items={confirmations} canEdit={false} />
      {conf && (
        <p className="small" style={{ margin: "12px 0 0" }}>
          <strong>Invoice confirmation:</strong> <span className={`badge ${conf.status === "COMPLETED" ? "badge-green" : conf.status === "RETURNED" || conf.status === "DISPATCH_FAILED" ? "badge-red" : ""}`}>{IC_STATUS_LABELS[conf.status]}</span>
          {conf.status === "RETURNED" && conf.returned_reason ? ` “${conf.returned_reason}” Upload a corrected invoice in Documents.` : ""}
        </p>
      )}
      {canEdit && (
        <details open={needsAccount} style={{ marginTop: 12 }}>
          <summary className="small">
            <strong>Customer&apos;s repayment account</strong>
            {st.account ? ` · ${st.account.bankName} ••••${st.account.accountNumber.slice(-4)}` : " · not recorded"}
          </summary>
          <div style={{ marginTop: 10 }}>
            <RepaymentAccountForm applicationId={appId} a={st.account} banks={banks} />
          </div>
        </details>
      )}
    </section>
  );
}
