import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { baseCtx } from "../../../../_lib/auth";
import { lookupSession, SESSION_COOKIE } from "@/server/auth/session";
import { buildDocumentPackage } from "@/server/domain/document-centre";
import { DomainError } from "@/server/errors";
import { contentDisposition } from "@/lib/download";

/** Document Centre: the facility's documents as one ZIP. Live session and case access are checked; audited. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new NextResponse("Not found.", { status: 404 });
  const ctx = await baseCtx();
  const r = await lookupSession((await cookies()).get(SESSION_COOKIE)?.value, ctx, { touch: true });
  if (r.status !== "ok") return new NextResponse("Session expired. Sign in again.", { status: 401 });
  const s = r.session;
  ctx.actor = { staffId: s.staffId, email: s.email, name: s.fullName, sessionId: s.sessionId, activeRole: s.activeRole };
  try {
    const pkg = await buildDocumentPackage(ctx, id, { includeEarlier: req.nextUrl.searchParams.get("earlier") === "1" });
    return new NextResponse(new Uint8Array(pkg.data), {
      status: 200,
      headers: { "Content-Type": "application/zip", "Content-Disposition": contentDisposition(pkg.filename), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (e) {
    if (e instanceof DomainError) return new NextResponse(e.message, { status: e.code === "NOT_FOUND" ? 404 : 403 });
    throw e;
  }
}
