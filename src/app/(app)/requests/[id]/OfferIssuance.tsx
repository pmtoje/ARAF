import { db } from "@/server/db";
import { formatLagos, formatDateOnly } from "@/server/time";
import { currentIssuance } from "@/server/domain/offer-issuance";
import { ActionForm, SubmitButton } from "@/components/forms";
import { resendOfferAction } from "./closing-actions";

/** Status of the offer letter issued after final approval: checks, delivery and signature. */
export function offerStatus(i: NonNullable<Awaited<ReturnType<typeof currentIssuance>>>): { label: string; tone: "green" | "warn" | "red" | "" } {
  if (i.signed_at) return { label: `Signed by the customer (${i.signing_method === "DIGITAL" ? "online" : "paper copy"})`, tone: "green" };
  if (i.check_status === "HELD") return { label: "Held: not sent", tone: "red" };
  if (i.send_status === "FAILED") return { label: "E-mail failed", tone: "red" };
  if (i.send_status === "DELIVERED") return { label: "Delivered to the customer · awaiting signature", tone: "" };
  if (i.send_status === "SENT") return { label: "Sent to the customer · awaiting signature", tone: "" };
  if (i.send_status === "QUEUED") return { label: "Sending", tone: "" };
  return { label: "Generated · not sent yet", tone: "warn" };
}

export async function OfferIssuance({ appId, canResend }: { appId: string; canResend: boolean }) {
  const i = await currentIssuance(db, appId);
  if (!i) return null;
  const st = offerStatus(i);
  const approver = i.approver_id ? (await db.query<{ full_name: string }>("SELECT full_name FROM staff WHERE id = $1", [i.approver_id])).rows[0]?.full_name : null;
  const row = (k: string, v: string | null) => (v ? (
    <div>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </div>
  ) : null);
  return (
    <div className="offer-issue" id="offer-letter">
      <div className="offer-issue-head">
        <strong>Offer letter</strong>
        <span className={`badge ${st.tone ? `badge-${st.tone}` : ""}`}>{st.label}</span>
      </div>
      {i.check_status === "HELD" && (
        <div className="alert alert-error" role="alert" style={{ margin: "8px 0" }}>
          <span>
            Not sent, because:
            <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
              {i.issues.map((x, n) => (
                <li key={n}>{x.message}</li>
              ))}
            </ul>
          </span>
        </div>
      )}
      {i.send_status === "FAILED" && i.failure_detail && <p className="small" style={{ color: "var(--danger, #b42318)" }}>{i.failure_detail}</p>}
      <dl className="offer-issue-meta small">
        {row("Final approval", approver ? `${approver}${i.approved_at ? `, ${formatLagos(i.approved_at)}` : ""}` : null)}
        {row("Template", i.template_version ? `version ${i.template_version}` : null)}
        {row("Letter", `document version ${i.document_version}`)}
        {row("Sent to", i.recipient_email)}
        {row("Sent", i.sent_at ? formatLagos(i.sent_at) : null)}
        {row("Delivered", i.delivered_at ? formatLagos(i.delivered_at) : null)}
        {row("Signed", i.signed_at ? `${formatLagos(i.signed_at)}${i.signature_date ? ` (signature date ${formatDateOnly(i.signature_date)})` : ""}` : null)}
        {row("Resent", i.resend_count ? `${i.resend_count} time${i.resend_count === 1 ? "" : "s"}` : null)}
      </dl>
      {canResend && i.check_status === "READY" && !i.signed_at && (i.send_status === "SENT" || i.send_status === "DELIVERED" || i.send_status === "FAILED") && (
        <ActionForm action={resendOfferAction} className="row">
          <input type="hidden" name="applicationId" value={appId} />
          <SubmitButton className="btn btn-sm">Resend the same letter</SubmitButton>
        </ActionForm>
      )}
    </div>
  );
}
