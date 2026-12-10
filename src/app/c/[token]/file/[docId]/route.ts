import { NextResponse, type NextRequest } from "next/server";
import { baseCtx } from "../../../../_lib/auth";
import { readCustomerPackDocument } from "@/server/domain/customer-pack";
import { DomainError } from "@/server/errors";

/** Customer link: download one of the pack's documents (the link is the only credential; access is audited). */
export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string; docId: string }> }) {
  const { token, docId } = await params;
  try {
    const { doc, data } = await readCustomerPackDocument(await baseCtx(), token, docId);
    return new NextResponse(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": doc.mime_type === "text/html" ? "text/html; charset=utf-8" : doc.mime_type,
        // ?view=1: shown in the signing page's frame (sandboxed; the letter cannot run anything).
        "Content-Disposition": `${req.nextUrl.searchParams.get("view") === "1" ? "inline" : "attachment"}; filename="${doc.filename.replace(/"/g, "")}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        ...(doc.mime_type === "text/html" ? { "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" } : {}),
      },
    });
  } catch (e) {
    if (e instanceof DomainError) return new NextResponse(e.code === "FORBIDDEN" ? e.message : "This document is not available.", { status: e.code === "FORBIDDEN" ? 429 : 404 });
    throw e;
  }
}
