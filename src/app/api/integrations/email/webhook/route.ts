import { NextResponse, type NextRequest } from "next/server";
import { handleEmailWebhook } from "@/server/notify/email-webhook";

/** Resend delivery confirmations (signed). Moves offer letters to "delivered" or "failed"; nothing else. */
export async function POST(req: NextRequest) {
  const raw = await req.text();
  if (raw.length > 256 * 1024) return NextResponse.json({ ok: false }, { status: 413 });
  const r = await handleEmailWebhook({ id: req.headers.get("svix-id") ?? "", timestamp: req.headers.get("svix-timestamp") ?? "", signature: req.headers.get("svix-signature") ?? "" }, raw);
  return NextResponse.json({ ok: r.ok }, { status: r.status });
}
