"use server";
import { revalidatePath } from "next/cache";
import { baseCtx } from "../../_lib/auth";
import { signOfferOnline, submitCustomerPack, uploadCustomerSigned } from "@/server/domain/customer-pack";
import { DomainError } from "@/server/errors";

export interface CustomerActionState {
  ok?: boolean;
  error?: string | null;
  message?: string | null;
  nonce?: number;
}

const fail = (e: unknown): CustomerActionState => {
  if (e instanceof DomainError) return { ok: false, error: e.message, nonce: Date.now() };
  console.error("[customer-pack]", e);
  return { ok: false, error: "Something went wrong. Please try again, or contact your Relationship Manager.", nonce: Date.now() };
};

/** Customer link: upload the signed copy of one document. */
export async function customerUploadAction(_p: CustomerActionState, fd: FormData): Promise<CustomerActionState> {
  const token = String(fd.get("token") ?? "");
  const kind = String(fd.get("kind") ?? "");
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose the signed file to upload.", nonce: Date.now() };
  try {
    const ctx = await baseCtx();
    await uploadCustomerSigned(ctx, token, kind, file.name, Buffer.from(await file.arrayBuffer()));
    revalidatePath(`/c/${token}`);
    return { ok: true, message: "Uploaded.", nonce: Date.now() };
  } catch (e) {
    return fail(e);
  }
}

/** Customer link: submit the signed documents back to the bank. */
export async function customerSubmitAction(_p: CustomerActionState, fd: FormData): Promise<CustomerActionState> {
  const token = String(fd.get("token") ?? "");
  try {
    const ctx = await baseCtx();
    await submitCustomerPack(ctx, token);
    revalidatePath(`/c/${token}`);
    return { ok: true, message: "Submitted. Thank you — your Relationship Manager has been notified.", nonce: Date.now() };
  } catch (e) {
    return fail(e);
  }
}

/** Customer link: sign the offer letter online, in its own signature area. */
export async function customerSignAction(_p: CustomerActionState, fd: FormData): Promise<CustomerActionState> {
  const token = String(fd.get("token") ?? "");
  try {
    const ctx = await baseCtx();
    await signOfferOnline(ctx, token, String(fd.get("signature") ?? ""), fd.get("accept") === "on");
    revalidatePath(`/c/${token}`);
    return { ok: true, message: "Signed. Thank you.", nonce: Date.now() };
  } catch (e) {
    return fail(e);
  }
}
