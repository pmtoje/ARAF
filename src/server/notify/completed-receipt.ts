/**
 * The "Completed" receipt sent to everyone who worked on a request once the Pre-disbursement Officer has uploaded
 * and sent the asset delivery form. Minimal, detailed, email-client safe (tables and inline styles only).
 * Customer-safe by design: no staff names, internal roles or internal-only references, so the same receipt can be
 * sent to the customer later. The link to the request is optional (staff only).
 */
import { PLATFORM_NAME } from "../brand";
import { formatKobo } from "../money";
import { formatLagos } from "../time";

export interface ReceiptData {
  ref: string;
  customer: string;
  product: string | null;
  amountKobo: number | null;
  transactionRef: string | null;
  disbursedAt: Date | null;
  completedAt: Date;
  /** Absolute URL of the bank logo (served from /email/alternative-bank-logo.png). */
  logoUrl?: string | null;
  /** Staff copies only: a link to the request in ARAF. */
  link?: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function completedReceipt(d: ReceiptData) {
  const subject = `Completed · ${d.ref} · ${d.customer}`;
  const facts: [string, string][] = [
    ["Customer", d.customer],
    ["Reference", d.ref],
    ...(d.product ? [["Product", d.product] as [string, string]] : []),
    ["Amount disbursed", d.amountKobo === null ? "—" : formatKobo(d.amountKobo)],
    ...(d.transactionRef ? [["Transaction reference", d.transactionRef] as [string, string]] : []),
    ...(d.disbursedAt ? [["Disbursed", formatLagos(d.disbursedAt)] as [string, string]] : []),
    ["Completed", formatLagos(d.completedAt)],
  ];

  const text = [
    PLATFORM_NAME,
    "",
    "COMPLETED",
    `${d.customer} · ${d.ref}`,
    "The asset has been delivered and the financing is complete.",
    "",
    ...facts.map(([k, v]) => `${k}: ${v}`),
    ...(d.link ? ["", `View the request: ${d.link}`] : []),
  ].join("\n");

  const row = (k: string, v: string, last = false) =>
    `<tr><td style="padding:10px 0;color:#6b6d76;font-size:13px;${last ? "" : "border-bottom:1px solid #eeeef0;"}">${esc(k)}</td><td align="right" style="padding:10px 0;color:#1c1d20;font-size:13px;font-weight:600;${last ? "" : "border-bottom:1px solid #eeeef0;"}">${esc(v)}</td></tr>`;

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f6;padding:32px 12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;">
  <tr><td style="padding:24px 32px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    <td valign="middle">${d.logoUrl ? `<img src="${esc(d.logoUrl)}" width="112" height="56" alt="The Alternative Bank" style="display:block;width:112px;height:56px;border:0;">` : `<span style="font-size:15px;font-weight:700;color:#1c1d20;">The Alternative Bank</span>`}</td>
    <td valign="middle" align="right" style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8a8c94;">Receipt</td>
  </tr></table></td></tr>
  <tr><td style="padding:16px 32px 0;"><div style="height:1px;background:#eeeef0;"></div></td></tr>
  <tr><td style="padding:24px 32px 6px;">
    <div style="width:44px;height:44px;border-radius:22px;background:#e7f6ec;color:#1f8a4c;font-size:24px;line-height:44px;text-align:center;font-weight:700;">&#10003;</div>
  </td></tr>
  <tr><td style="padding:10px 32px 0;font-size:26px;font-weight:700;color:#1c1d20;letter-spacing:-.01em;">Completed</td></tr>
  <tr><td style="padding:6px 32px 0;font-size:14px;color:#6b6d76;line-height:1.5;">${esc(d.customer)} · ${esc(d.ref)}<br>The asset has been delivered and the financing is complete.</td></tr>
  ${d.amountKobo === null ? "" : `<tr><td style="padding:22px 32px 0;"><div style="font-size:12px;color:#8a8c94;">Amount disbursed</div><div style="font-size:30px;font-weight:700;color:#1c1d20;letter-spacing:-.01em;">${esc(formatKobo(d.amountKobo))}</div></td></tr>`}
  <tr><td style="padding:18px 32px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${facts
    .filter(([k]) => k !== "Amount disbursed")
    .map(([k, v], i, a) => row(k, v, i === a.length - 1))
    .join("")}</table></td></tr>
  ${d.link ? `<tr><td style="padding:28px 32px 0;"><a href="${esc(d.link)}" style="display:inline-block;background:#1c1d20;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 20px;border-radius:10px;">View the request</a></td></tr>` : ""}
  <tr><td style="padding:24px 32px 32px;font-size:12px;color:#a0a2a9;">Keep this receipt for your records.</td></tr>
</table>
</td></tr></table></body></html>`;

  return { subject, text, html };
}
