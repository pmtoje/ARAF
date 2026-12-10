"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "../../../_lib/auth";
import { toActionError, type ActionState } from "../../../_lib/action";
import { decideIntelligenceException, requestIntelligenceException, submitJustifications } from "@/server/domain/intelligence-review";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "");
const done = (appId: string, message: string): ActionState => {
  revalidatePath(`/requests/${appId}`);
  return { ok: true, message, nonce: Date.now() };
};

export async function justifyAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const appId = s(fd, "appId");
  try {
    const answers: Record<string, string> = {};
    for (const [k, v] of fd.entries()) if (k.startsWith("j:")) answers[k.slice(2)] = String(v);
    const r = await submitJustifications(ctx, appId, answers);
    return done(appId, r.left ? `Saved. ${r.left} point${r.left === 1 ? "" : "s"} still to justify.` : "Justification sent. The reviewer can now act on the request.");
  } catch (e) {
    const err = await toActionError(e);
    // Field errors are keyed by item; show them against the matching box.
    if (err.fields) err.fields = Object.fromEntries(Object.entries(err.fields).map(([k, v]) => [`j:${k}`, v]));
    return err;
  }
}

export async function requestExceptionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const appId = s(fd, "appId");
  try {
    await requestIntelligenceException(ctx, appId, s(fd, "reason"));
    return done(appId, "Sent to the Unit Head. You will be told when they decide.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function decideExceptionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const appId = s(fd, "appId");
  try {
    const approve = s(fd, "decision") === "approve";
    await decideIntelligenceException(ctx, s(fd, "exceptionId"), approve, s(fd, "note"));
    return done(appId, approve ? "Exception approved. The RM has been told to resubmit." : "Exception declined. The RM has been told.");
  } catch (e) {
    return toActionError(e);
  }
}
