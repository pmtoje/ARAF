"use server";
import { parseVerification } from "@/lib/approval-checklists";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "../../_lib/auth";
import { toActionError, type ActionState } from "../../_lib/action";
import { createDraft, saveDraft, submitApplication, performTaskAction, sendReminder, type BookingInput } from "@/server/domain/workflow";
import { removeDocument, uploadDocument } from "@/server/domain/documents";
import { parseCalculatorForm, recordAssessment } from "@/server/domain/assessment";
import { generateOffer } from "@/server/domain/offer";
import { revealIdentifiers } from "@/server/domain/views";
import { invalid } from "@/server/errors";
import { parseNairaToKobo } from "@/server/money";
import type { TaskAction } from "@/server/domain/stages";
import type { ApplicantType } from "@/server/domain/application-data";

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

export async function createDraftAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  let id: string;
  try {
    id = (await createDraft(ctx, { initiatorRole: str(fd, "initiatorRole"), applicantType: str(fd, "applicantType") as ApplicantType, customerCategory: str(fd, "customerCategory") || null, daoCode: str(fd, "daoCode"), branchCode: str(fd, "branchCode") || null })).id;
  } catch (e) {
    return toActionError(e);
  }
  redirect(`/requests/${id}/edit`);
}

interface DraftPayload {
  data: Record<string, unknown>;
  items: { description: string; quantity: string; unitCost: string }[];
  directors: { id?: string | null; fullName: string; bvn: string }[];
  bvn: string;
  tin: string;
  amount: string;
  tenor: string;
}

function parsePayload(raw: string) {
  const p = JSON.parse(raw) as DraftPayload;
  const fields: Record<string, string> = {};
  const amount = p.amount ? parseNairaToKobo(p.amount) : null;
  if (p.amount && amount === null) fields.requestedAmountKobo = "Enter the amount in naira (up to 2 decimal places).";
  const items = p.items
    .filter((i) => i.description || i.quantity || i.unitCost)
    .map((i, idx) => {
      const unit = parseNairaToKobo(i.unitCost || "0");
      const qty = Number.parseInt(i.quantity || "0", 10);
      if (unit === null) fields[`items.${idx}.unitCost`] = `Item ${idx + 1}: enter the unit cost in naira.`;
      if (!Number.isInteger(qty) || qty < 0) fields[`items.${idx}.quantity`] = `Item ${idx + 1}: enter a whole quantity.`;
      return { description: i.description.trim(), quantity: Math.max(0, qty || 0), unitCostKobo: unit ?? 0 };
    });
  if (Object.keys(fields).length) throw invalid("Some fields are not valid.", fields);
  const tenor = p.tenor ? Number.parseInt(p.tenor, 10) : null;
  return {
    data: { ...p.data, requestedAmountKobo: amount, tenorMonths: Number.isFinite(tenor) ? tenor : null, items, rbeId: (p.data.rbeId as string) || null },
    bvn: p.bvn || null,
    tin: p.tin || null,
    directors: p.directors,
  };
}

export async function saveDraftAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const appId = str(fd, "applicationId");
  const intent = str(fd, "intent");
  try {
    const parsed = parsePayload(str(fd, "payload"));
    await saveDraft(ctx, appId, { data: parsed.data, bvn: parsed.bvn, tin: parsed.tin, directors: parsed.directors });
    if (intent === "submit") {
      const taskId = str(fd, "taskId");
      if (taskId) await performTaskAction(ctx, { taskId, action: "RESUBMIT", idempotencyKey: str(fd, "idempotencyKey") });
      else await submitApplication(ctx, appId, str(fd, "idempotencyKey"));
    }
  } catch (e) {
    return toActionError(e);
  }
  if (intent === "submit") redirect(`/requests/${appId}?submitted=1`);
  return { ok: true, message: "Draft saved.", nonce: Date.now() };
}

export async function uploadDocumentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose a file to upload." };
  try {
    const r = await uploadDocument(ctx, {
      applicationId: str(fd, "applicationId"),
      category: str(fd, "category"),
      filename: file.name,
      data: Buffer.from(await file.arrayBuffer()),
      replacesDocumentId: str(fd, "replacesDocumentId") || null,
    });
    if (r.scanStatus === "REJECTED") return { ok: false, error: "The file failed the malware scan and was quarantined. It will not be used." };
    return { ok: true, message: r.scanStatus === "CLEAN" ? `Uploaded (version ${r.version}).` : "Uploaded. The file is in quarantine until the scan completes.", nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}

/** Remove a document uploaded in error (see removeDocument for who may and when). */
export async function deleteDocumentAction(documentId: string, reason?: string): Promise<{ ok: boolean; error?: string }> {
  const { ctx } = await requireUser();
  if (!/^[0-9a-f-]{36}$/i.test(documentId)) return { ok: false, error: "Document not found." };
  try {
    await removeDocument(ctx, documentId, typeof reason === "string" ? reason.slice(0, 500) : null);
    revalidatePath("/requests", "layout");
    return { ok: true };
  } catch (e) {
    const state = await toActionError(e);
    return { ok: false, error: state.error ?? "Could not remove the document." };
  }
}

export async function taskActionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const action = str(fd, "action") as TaskAction;
  let booking: BookingInput | undefined;
  try {
    if (action === "DISBURSED") {
      const sched = JSON.parse(str(fd, "schedule") || "[]") as { dueDate: string; amount: string }[];
      booking = {
        amountKobo: parseNairaToKobo(str(fd, "amount")) ?? -1,
        disbursedOn: str(fd, "disbursedOn"),
        transactionRef: str(fd, "transactionRef"),
        schedule: sched.map((s) => ({ dueDate: s.dueDate, amountKobo: parseNairaToKobo(s.amount) ?? -1 })),
        branchName: str(fd, "branchName"),
        branchCode: str(fd, "branchCode"),
        rmName: str(fd, "rmName"),
        daoCode: str(fd, "daoCode"),
        disbursementLedgerAccount: str(fd, "disbursementLedgerAccount"),
        ledgerAccountNumber: str(fd, "ledgerAccountNumber"),
        repaymentMethod: str(fd, "repaymentMethod") as "MONTHLY" | "QUARTERLY" | "WEEKLY",
      };
    }
    const lv = str(fd, "lockVersion");
    const r = await performTaskAction(ctx, {
      taskId: str(fd, "taskId"),
      action,
      reason: str(fd, "reason") || null,
      reworkNote: str(fd, "reworkNote") || null,
      idempotencyKey: str(fd, "idempotencyKey"),
      expectedLockVersion: lv ? Number(lv) : null,
      invoiceLogged: fd.get("invoiceLogged") === "on" || fd.get("invoiceLogged") === "true",
      invoiceDialogConfirmed: fd.get("invoiceDialogConfirmed") === "true",
      crmsLogged: fd.get("crmsLogged") === "on" || fd.get("crmsLogged") === "true",
      dsrExceptionJustification: str(fd, "dsrExceptionJustification") || null,
      booking,
      visitComments: str(fd, "visitComments") || null,
      rmPhotoConfirmed: fd.get("rmPhotoConfirmed") === "on" || fd.get("rmPhotoConfirmed") === "true",
      contractStepsConfirmed: fd.get("contractStepsConfirmed") === "on" || fd.get("contractStepsConfirmed") === "true",
      verification: parseVerification(fd.get("verification")),
      proposedAmountKobo: action === "PROPOSE_AMOUNT" ? (parseNairaToKobo(str(fd, "proposedAmount")) ?? -1) : null,
      disbursement: ["OKAY", "APPROVE_DISBURSEMENT", "INITIATE_BOOKING", "APPROVE_BOOKING", "SUBMIT_POST_DISBURSEMENT"].includes(action)
        ? {
            dealNumber: str(fd, "dealNumber") || undefined,
            initiationRef: str(fd, "initiationRef") || undefined,
            ledgerAccount: str(fd, "ledgerAccount") || undefined,
            amountKobo: str(fd, "disbursedAmount") ? (parseNairaToKobo(str(fd, "disbursedAmount")) ?? -1) : undefined,
            transactionRef: str(fd, "transactionRef") || undefined,
            valueDate: str(fd, "valueDate") || undefined,
            remarks: str(fd, "remarks") || undefined,
          }
        : null,
      facilityBooking:
        action === "BOOK_FACILITY" || action === "INITIATE_BOOKING"
          ? {
              bookingRef: str(fd, "bookingRef"),
              principalKobo: parseNairaToKobo(str(fd, "principal")) ?? -1,
              firstDueDate: str(fd, "firstDueDate"),
              branchName: str(fd, "branchName"),
              branchCode: str(fd, "branchCode"),
              rmName: str(fd, "rmName"),
              daoCode: str(fd, "daoCode"),
              disbursementLedgerAccount: str(fd, "disbursementLedgerAccount"),
              ledgerAccountNumber: str(fd, "ledgerAccountNumber"),
              repaymentMethod: str(fd, "repaymentMethod") as "MONTHLY" | "QUARTERLY" | "WEEKLY",
            }
          : null,
    });
    return { ok: true, message: r.message, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}

export async function assessmentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const raw: Record<string, string> = {};
    for (const [k, v] of fd.entries()) if (typeof v === "string") raw[k] = v;
    const inputs = parseCalculatorForm(raw);
    const started = str(fd, "startedAt");
    const r = await recordAssessment(ctx, str(fd, "applicationId"), inputs, started ? new Date(started) : undefined);
    return { ok: true, message: `Assessment saved: APR ${r.aprPercent}%, DSR ${r.dsrPercent}%.`, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}

export async function generateOfferAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const r = await generateOffer(ctx, str(fd, "applicationId"));
    return { ok: true, message: `Offer generated from template version ${r.templateVersion}.`, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}

export async function reminderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const r = await sendReminder(ctx, str(fd, "applicationId"), str(fd, "idempotencyKey"));
    return { ok: true, message: r.replayed ? "Reminder already sent." : r.message, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}

export async function revealAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const data = await revealIdentifiers(ctx, str(fd, "applicationId"));
    return { ok: true, data, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}
