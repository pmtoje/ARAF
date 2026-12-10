"use server";
import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { requireUser } from "../../_lib/auth";
import { toActionError, type ActionState } from "../../_lib/action";
import { performTaskAction } from "@/server/domain/workflow";
import { recordCrms, recordInvoiceConfirmation, remindRmForDocuments } from "@/server/domain/pdo-desk";
import type { TaskAction } from "@/server/domain/stages";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "");
const done = (message: string): ActionState => {
  revalidatePath("/desk");
  return { ok: true, message, nonce: Date.now() };
};

/** The PDO's two decisions from the desk: send to Disbursement Officer 1, or verified for the final booking. */
const DESK_ACTIONS: readonly TaskAction[] = ["CLEAR_PACK", "VERIFY_DOCUMENTS"];

export async function deskTaskAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const action = s(fd, "action") as TaskAction;
    if (!DESK_ACTIONS.includes(action)) throw new Error("Not available here.");
    const r = await performTaskAction(ctx, { taskId: s(fd, "taskId"), action, idempotencyKey: s(fd, "key") || randomUUID(), reason: s(fd, "reason") || null });
    return done(r.message ?? "Done.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function invoiceAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    await recordInvoiceConfirmation(ctx, s(fd, "appId"), { remarks: s(fd, "remarks"), emailed: fd.get("emailed") === "on" });
    return done("Invoice confirmation recorded.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function crmsAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    await recordCrms(ctx, s(fd, "appId"));
    return done("CRMS recorded.");
  } catch (e) {
    return toActionError(e);
  }
}

export async function remindRmAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    return done(await remindRmForDocuments(ctx, s(fd, "appId")));
  } catch (e) {
    return toActionError(e);
  }
}
