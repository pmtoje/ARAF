/**
 * The customer signs and returns the offer pack online: the e-mail (copied to the RM and the Unit Head) carries a
 * personal link; the customer downloads the documents, uploads signed copies and submits; the request is flagged
 * back in the RM's queue. The RM can still upload on the customer's behalf.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { ctxFor, makePdf } from "@/server/demo/scenario";
import { applyConfig, createRetailCase, driveBusinessReview, driveCredit, syntheticConfig } from "@/server/demo/retail-scenario";
import { generateClosingDocuments, saveRepaymentAccount } from "@/server/domain/closing-docs";
import { customerPackView, customerReturned, readCustomerPackDocument, submitCustomerPack, uploadCustomerSigned } from "@/server/domain/customer-pack";
import { uploadDocument } from "@/server/domain/documents";
import type { Ctx } from "@/server/context";

beforeEach(resetDb);

const N = (n: number) => n * 100;
const RM = "rm.bola@altbank.ng";
const customer = (): Ctx => ({ actor: null, now: new Date(), correlationId: randomUUID(), ip: `203.0.113.${Math.floor(Math.random() * 200)}`, userAgent: "customer-test" });
const mails = async (id: string, kind = "CUSTOMER_CLOSING_PACK") => (await db.query("SELECT to_addresses, cc_addresses, body_text, subject FROM notification_outbox WHERE kind = $2 AND application_id = $1 ORDER BY created_at", [id, kind])).rows;
const tokenIn = (text: string) => /\/c\/([A-Za-z0-9_-]{30,80})/.exec(text)?.[1] ?? "";

async function packSent() {
  await db.query("UPDATE document_settings SET customer_email_enabled = true, customer_email_enabled_at = now() - interval '1 hour'");
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
  const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
  await driveBusinessReview(id);
  await driveCredit(id);
  await generateClosingDocuments(id);
  await saveRepaymentAccount(await ctxFor(RM), id, { bankName: "Access Bank Plc", accountNumber: "0123456789", accountName: "Amina Bello", branch: "Yaba", townCity: "Lagos" });
  // the offer goes first; the GSI and Remita follow with a new link that replaces the first
  const all = await mails(id);
  const m = all[all.length - 1];
  return { id, mail: m, sent: all.length, token: tokenIn(m.body_text) };
}

describe("customer signs and returns the pack online", () => {
  it("the e-mail carries all three documents' link and copies the RM and the Unit Head", async () => {
    const { mail, token } = await packSent();
    expect(mail.cc_addresses).toEqual([RM, "unit.head@altbank.ng"]);
    expect(mail.body_text).toMatch(/Sign and return online/);
    expect(token.length).toBeGreaterThan(30);
    // Only a hash of the token is stored.
    expect((await db.query("SELECT 1 FROM customer_pack_links WHERE token_hash = $1", [token])).rowCount).toBe(0);
  });

  it("download, upload signed copies, submit: the signed documents land on the request and it is flagged for the RM", async () => {
    const { id, token } = await packSent();
    const v = (await customerPackView(customer(), token))!;
    expect(v.open).toBe(true);
    expect(v.items.map((i) => i.kind)).toEqual(["OFFER", "GSI", "REMITA_SETUP"]);
    const dl = await readCustomerPackDocument(customer(), token, v.items[0].documentId);
    expect(dl.data.length).toBeGreaterThan(0);
    await expect(readCustomerPackDocument(customer(), token, randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });

    await uploadCustomerSigned(customer(), token, "OFFER", "signed-offer.pdf", makePdf("signed offer"));
    await expect(submitCustomerPack(customer(), token)).rejects.toThrow(/GSI mandate form/);
    await uploadCustomerSigned(customer(), token, "GSI", "signed-gsi.pdf", makePdf("signed gsi"));
    await uploadCustomerSigned(customer(), token, "REMITA_SETUP", "signed-remita.pdf", makePdf("signed remita"));
    await submitCustomerPack(customer(), token);

    const docs = (await db.query("SELECT category, uploaded_by, uploaded_role, meta->>'source' AS source, scan_status FROM documents WHERE application_id = $1 AND meta->>'source' = 'CUSTOMER_LINK' ORDER BY category", [id])).rows;
    expect(docs.map((d) => d.category)).toEqual(["GSI_FORM", "REMITA_MANDATE", "SIGNED_OFFER"]);
    expect(docs.every((d) => d.uploaded_by === null && d.uploaded_role === "CUSTOMER" && d.scan_status === "CLEAN")).toBe(true);
    expect((await customerPackView(customer(), token))!.submittedAt).toBeTruthy();
    expect([...(await customerReturned(db, [id]))]).toEqual([id]);
    const n = (await db.query("SELECT s.email FROM notifications n JOIN staff s ON s.id = n.recipient_id WHERE n.kind = 'CUSTOMER_PACK_RETURNED' AND n.application_id = $1 ORDER BY s.email", [id])).rows.map((r) => r.email);
    expect(n).toEqual([RM, "unit.head@altbank.ng"]);
    const back = await mails(id, "CUSTOMER_PACK_RETURNED");
    expect(back[0].to_addresses).toEqual([RM]);
    expect(back[0].cc_addresses).toEqual(["unit.head@altbank.ng"]);
    // After submitting, the customer cannot change the documents through the link.
    await expect(uploadCustomerSigned(customer(), token, "OFFER", "again.pdf", makePdf("x"))).rejects.toThrow(/already submitted/);
    const audit = (await db.query("SELECT action FROM audit_events WHERE application_id = $1 AND action LIKE 'CUSTOMER_PACK_%' ORDER BY id", [id])).rows.map((r) => r.action);
    expect(audit).toEqual(expect.arrayContaining(["CUSTOMER_PACK_SENT", "CUSTOMER_PACK_OPENED", "CUSTOMER_PACK_DOWNLOAD", "CUSTOMER_PACK_SUBMITTED"]));
  });

  it("an unknown link shows nothing; a re-sent pack replaces the link; the link closes when the pack moves on", async () => {
    const { id, token, sent } = await packSent();
    expect(await customerPackView(customer(), "x".repeat(43))).toBeNull();
    // The repayment account changes: updated documents are re-sent with a new link; the first one is closed.
    await saveRepaymentAccount(await ctxFor(RM), id, { bankName: "Zenith Bank Plc", accountNumber: "1234567890", accountName: "Amina Bello", branch: "", townCity: "Lagos" });
    const m = await mails(id);
    expect(m).toHaveLength(sent + 1);
    const token2 = tokenIn(m[sent].body_text);
    expect(token2).not.toBe(token);
    expect((await customerPackView(customer(), token))!.open).toBe(false);
    await expect(uploadCustomerSigned(customer(), token, "OFFER", "s.pdf", makePdf("s"))).rejects.toThrow(/newer link/);
    expect((await customerPackView(customer(), token2))!.open).toBe(true);
    await db.query("UPDATE applications SET stage = 'CO3_PACK_REVIEW' WHERE id = $1", [id]);
    const closed = (await customerPackView(customer(), token2))!;
    expect(closed.open).toBe(false);
    expect(closed.closedReason).toMatch(/already been received/);
  });

  it("the RM can still upload the signed copies on the customer's behalf", async () => {
    const { id } = await packSent();
    const r = await uploadDocument(await ctxFor(RM), { applicationId: id, category: "SIGNED_OFFER", filename: "signed-by-customer-on-paper.pdf", data: makePdf("paper signature") });
    expect(r.scanStatus).toBe("CLEAN");
  });
});
