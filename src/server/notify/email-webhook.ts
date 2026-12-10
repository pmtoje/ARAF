/**
 * E-mail provider delivery confirmations (Resend webhooks, signed with Svix). Only a correctly signed, recent event is
 * used, and only to move an offer letter from "sent" to "delivered" (or to "failed" when it bounced). Nothing else is
 * trusted from the payload.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";
import { onProviderEvent } from "../domain/offer-issuance";

export function verifySvix(secret: string, id: string, timestamp: string, body: string, signatureHeader: string, now = Date.now()): boolean {
  if (!secret || !id || !timestamp || !signatureHeader) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  return signatureHeader.split(" ").some((part) => {
    const [ver, sig] = part.split(",");
    if (ver !== "v1" || !sig) return false;
    const got = Buffer.from(sig, "base64");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export async function handleEmailWebhook(headers: { id: string; timestamp: string; signature: string }, body: string): Promise<{ ok: boolean; status: number }> {
  if (!verifySvix(config.resend.webhookSecret, headers.id, headers.timestamp, body, headers.signature)) return { ok: false, status: 401 };
  let evt: { type?: string; data?: { email_id?: string } };
  try {
    evt = JSON.parse(body);
  } catch {
    return { ok: false, status: 400 };
  }
  const id = evt.data?.email_id;
  if (!id) return { ok: true, status: 200 };
  if (evt.type === "email.delivered") await onProviderEvent(id, "DELIVERED");
  else if (evt.type === "email.bounced") await onProviderEvent(id, "BOUNCED");
  else if (evt.type === "email.complained") await onProviderEvent(id, "COMPLAINED");
  return { ok: true, status: 200 };
}
