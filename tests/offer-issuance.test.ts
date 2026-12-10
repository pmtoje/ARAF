import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, withTx } from "@/server/db";
import { resetDb } from "./helpers";
import { act, appRow, approveFirstReview, createSubmittedCase, ctxFor, makePdf, openTaskOf } from "@/server/demo/scenario";
import { setSwitch } from "@/server/domain/switches";
import { assembleBouquet, concurBouquet, markInspected, sampleMember, saveBouquetSettings } from "@/server/domain/bouquet";
import { applyConfig, createRetailCase, driveBusinessReview, recordFinal, syntheticConfig } from "@/server/demo/retail-scenario";
import { encryptField } from "@/server/crypto";
import { generateClosingDocuments, runDocumentGeneration } from "@/server/domain/closing-docs";
import { currentIssuance, onOutboxResult, onProviderEvent, resendOffer } from "@/server/domain/offer-issuance";
import { checkLetter, readFields, SIGN_CUSTOMER, SIGN_DATE } from "@/server/domain/offer-letter";
import { signOfferOnline } from "@/server/domain/customer-pack";
import { uploadDocument } from "@/server/domain/documents";
import { processOutbox } from "@/server/jobs/outbox";
import { objectStore } from "@/server/storage";
import { systemCtx } from "@/server/context";
import { verifySvix } from "@/server/notify/email-webhook";
import { facilityState } from "@/server/domain/facility-timeline";

const N = (naira: number) => naira * 100;
const PNG = `data:image/png;base64,${readFileSync("templates/offers/vendor-financing-murabaha/footer.png").toString("base64")}`;
const bankTemplate = readFileSync("templates/offers/vendor-financing-murabaha/template.html", "utf8");

/** A Vendor Financing request at the Divisional Head, with the details the bank's letter needs. */
async function atDh(o: { amount?: number; tin?: boolean; bvn?: boolean; email?: string } = {}) {
  const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(o.amount ?? 10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
  if (o.tin !== false) await db.query("UPDATE application_versions SET tin_enc = $2 WHERE application_id = $1", [id, encryptField("12345678-0001")]);
  if (o.bvn === false) await db.query("UPDATE application_versions SET bvn_enc = NULL WHERE application_id = $1", [id]);
  if (o.email) await db.query("UPDATE application_versions SET data = jsonb_set(data, '{email}', to_jsonb($2::text)) WHERE application_id = $1", [id, o.email]);
  await driveBusinessReview(id); // Team Lead, Unit Head
  await recordFinal(id);
  await act(id, "APPROVE", { reason: "Credit review: eligibility, documents and DSR verified (synthetic)." });
  expect((await openTaskOf(id)).stage).toBe("DIVISIONAL_HEAD_REVIEW");
  return id;
}
const issued = async (id: string) => (await db.query("SELECT * FROM offer_issuances WHERE application_id = $1 ORDER BY created_at", [id])).rows;
const docText = async (documentId: string) => {
  const d = (await db.query("SELECT storage_key FROM documents WHERE id = $1", [documentId])).rows[0];
  return (await objectStore().get(d.storage_key)).toString("utf8");
};
const bodyOf = (html: string) => /<body[^>]*>([\s\S]*)<\/body>/.exec(html)![1];
const customerMails = async () => (await db.query("SELECT * FROM notification_outbox WHERE kind = 'CUSTOMER_CLOSING_PACK' ORDER BY created_at")).rows;
const tokenOf = (text: string) => /\/c\/([A-Za-z0-9_-]{30,80})/.exec(text)![1];
const activeTemplate = async () => (await db.query("SELECT body_html FROM offer_templates WHERE status = 'ACTIVE' AND product_code = 'VENDOR_FINANCING' ORDER BY structure LIMIT 1")).rows[0].body_html as string;

beforeEach(async () => {
  await resetDb();
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
  await db.query("UPDATE document_settings SET customer_email_enabled = true, customer_email_enabled_at = now() - interval '1 day' WHERE id = 1");
});

describe("offer letter after final Divisional Head approval", () => {
  it("is not generated or sent before final approval; afterwards it uses the bank template and the approved figures, and goes to the customer", async () => {
    const id = await atDh();
    await generateClosingDocuments(id);
    expect(await issued(id)).toHaveLength(0);
    expect(await customerMails()).toHaveLength(0);
    await act(id, "APPROVE", {}); // Divisional Head: final approval
    await generateClosingDocuments(id);
    const [i] = await issued(id);
    expect(i).toMatchObject({ check_status: "READY", send_status: "QUEUED", recipient_email: "amina@example.com" });
    const dh = (await db.query("SELECT d.id, d.actor_id FROM decisions d WHERE d.application_id = $1 AND d.stage = 'DIVISIONAL_HEAD_REVIEW'", [id])).rows[0];
    expect([i.approval_decision_id, i.approver_id]).toEqual([dh.id, dh.actor_id]);
    // The letter is the bank's template with only its fields filled.
    const html = await docText(i.document_id);
    const read = readFields(await activeTemplate(), bodyOf(html))!;
    expect(read).not.toBeNull();
    expect(checkLetter(await activeTemplate(), bodyOf(html))).toEqual([]);
    const f = (k: string) => read.values.get(k)![0];
    expect(f("cost_price")).toBe("₦10,000,000.00");
    expect(f("cost_price_words")).toBe("Ten Million Naira Only");
    expect(f("customer_name")).toContain("Amina Bello trading under the name and style");
    expect(f("takaful_choice_noor")).toBe("Noor Takaful");
    expect(f("bank_signatory_1_title")).toBe("Team Lead");
    expect(f("customer_signature")).toBe(SIGN_CUSTOMER);
    expect(html).not.toMatch(/\{\{[a-z0-9_]+\}\}/);
    // Sent = accepted by the e-mail provider; delivered only on the provider's confirmation.
    await processOutbox();
    expect((await currentIssuance(db, id))!.send_status).toBe("SENT");
    const o = (await customerMails())[0];
    expect(o.to_addresses).toEqual(["amina@example.com"]);
    expect(o.attachment_document_ids).toContain(i.document_id);
    await onProviderEvent(o.provider_message_id, "DELIVERED");
    expect((await currentIssuance(db, id))!.send_status).toBe("DELIVERED");
    expect((await facilityState(db, id, new Date()))!.offer!.label).toMatch(/delivered/i);
  });

  it("uses the final approved amount where it differs from the requested amount", async () => {
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    await db.query("UPDATE application_versions SET tin_enc = $2 WHERE application_id = $1", [id, encryptField("12345678-0001")]);
    await act(id, "RECOMMEND", { reason: "Viable proposal; DSR within threshold.", visitComments: "Management visit completed; business operating as described.", rmPhotoConfirmed: true });
    await act(id, "PROPOSE_AMOUNT", { proposedAmountKobo: N(6_000_000), reason: "Pending ₦4m facility with another bank on CRMS." }); // Unit Head
    await act(id, "ACCEPT_AMOUNT", { reason: "Customer agreed by phone." });
    await act(id, "APPROVE", {});
    await recordFinal(id, { principalKobo: N(6_000_000) });
    await act(id, "APPROVE", { reason: "Credit review: eligibility, documents and DSR verified (synthetic)." });
    await act(id, "APPROVE", {}); // Divisional Head
    await generateClosingDocuments(id);
    const [i] = await issued(id);
    const read = readFields(await activeTemplate(), bodyOf(await docText(i.document_id)))!;
    expect(read.values.get("cost_price")![0]).toBe("₦6,000,000.00");
    expect(read.values.get("cost_price_words")![0]).toBe("Six Million Naira Only");
  });

  it("missing data holds the letter: the issue is recorded, the RM and Super Admin are told, nothing is sent and the approval stands", async () => {
    const id = await atDh({ bvn: false });
    await act(id, "APPROVE", {});
    await generateClosingDocuments(id);
    const [i] = await issued(id);
    expect(i.check_status).toBe("HELD");
    expect(i.issues.map((x: { message: string }) => x.message).join(" ")).toMatch(/Bank Verification Number is missing/);
    expect(await customerMails()).toHaveLength(0);
    expect((await db.query("SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'OFFER_HELD'")).rows[0].n).toBe(1);
    expect((await db.query("SELECT count(*)::int AS n FROM notifications WHERE kind = 'OFFER_HELD'")).rows[0].n).toBeGreaterThanOrEqual(2);
    expect((await db.query("SELECT invalidated_at FROM decisions WHERE application_id = $1 AND stage = 'DIVISIONAL_HEAD_REVIEW'", [id])).rows[0].invalidated_at).toBeNull();
    await expect(resendOffer(await ctxFor("rm.bola@altbank.ng"), id)).rejects.toMatchObject({ code: "GATE" });
    expect((await facilityState(db, id, new Date()))!.offer!.tone).toBe("danger");
  });

  it("checks catch unfilled fields, words that do not match the figures, wording changes and values too long for their space", () => {
    const tpl = "<p>{{customer_name}}: {{cost_price}} ({{cost_price_words}})</p>";
    expect(checkLetter(tpl, "<p>A: ₦5,000.00 (Five Thousand Naira Only)</p>")).toEqual([]);
    expect(checkLetter(tpl, "<p>A: ₦5,000.00 (Six Thousand Naira Only)</p>").map((x) => x.code)).toEqual(["WORDS_MISMATCH"]);
    expect(checkLetter(tpl, "<p>A: {{cost_price}} (Five Thousand Naira Only)</p>").map((x) => x.code)).toContain("UNFILLED");
    expect(checkLetter(tpl, "<b>A: ₦5,000.00 (Five Thousand Naira Only)</b>").map((x) => x.code)).toEqual(["TEMPLATE_MISMATCH"]);
    expect(checkLetter(tpl, `<p>${"X".repeat(141)}: ₦5,000.00 (Five Thousand Naira Only)</p>`).map((x) => x.code)).toEqual(["TOO_LONG"]);
  });

  it("repeated approval events never create a second letter or e-mail", async () => {
    const id = await atDh();
    await act(id, "APPROVE", {});
    await generateClosingDocuments(id);
    await generateClosingDocuments(id);
    await runDocumentGeneration();
    await withTx(async (tx) => {
      const { queueClosingDocuments } = await import("@/server/domain/closing-docs");
      const a = (await tx.query("SELECT current_version_id FROM applications WHERE id = $1", [id])).rows[0];
      await queueClosingDocuments(tx, id, a.current_version_id, new Date());
    });
    await generateClosingDocuments(id);
    expect(await issued(id)).toHaveLength(1);
    expect((await db.query("SELECT count(*)::int AS n FROM documents WHERE application_id = $1 AND category = 'GENERATED_OFFER'", [id])).rows[0].n).toBe(1);
    expect(await customerMails()).toHaveLength(1);
  });

  it("a failed e-mail is recorded and the RM told; an authorised resend uses the same letter", async () => {
    const id = await atDh();
    await act(id, "APPROVE", {});
    await generateClosingDocuments(id);
    const [first] = await customerMails();
    await withTx((tx) => onOutboxResult(tx, first.id, "DEAD", new Date(), "SMTP 550 mailbox unavailable"));
    const i = (await currentIssuance(db, id))!;
    expect(i.send_status).toBe("FAILED");
    expect((await db.query("SELECT 1 FROM notifications WHERE kind = 'OFFER_SEND_FAILED'")).rowCount).toBe(1);
    await expect(resendOffer(await ctxFor("tl.lagos@altbank.ng"), id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await resendOffer(await ctxFor((await db.query("SELECT s.email FROM applications a JOIN staff s ON s.id = a.initiator_id WHERE a.id = $1", [id])).rows[0].email), id);
    const mails = await customerMails();
    expect(mails).toHaveLength(2);
    expect(mails[1].attachment_document_ids).toContain(i.document_id); // the same issued letter
    expect(tokenOf(mails[1].body_text)).not.toBe(tokenOf(mails[0].body_text));
    expect((await currentIssuance(db, id))!).toMatchObject({ send_status: "QUEUED", resend_count: 1, document_id: i.document_id });
    // The first link no longer works.
    const v = await (await import("@/server/domain/customer-pack")).customerPackView(systemCtx(new Date()), tokenOf(mails[0].body_text));
    expect(v!.open).toBe(false);
  });

  it("digital signing: the customer signs in the letter's own signature area; only that area changes; acceptance is recorded", async () => {
    const id = await atDh();
    await act(id, "APPROVE", {});
    await generateClosingDocuments(id);
    await processOutbox();
    const token = tokenOf((await customerMails())[0].body_text);
    const i = (await currentIssuance(db, id))!;
    expect(i.signed_at).toBeNull(); // sending is not acceptance
    const ctx = systemCtx(new Date());
    await expect(signOfferOnline(ctx, token, PNG, false)).rejects.toMatchObject({ code: "VALIDATION" });
    await signOfferOnline(ctx, token, PNG, true);
    const s = (await currentIssuance(db, id))!;
    expect(s).toMatchObject({ signing_method: "DIGITAL" });
    expect(s.signed_at).not.toBeNull();
    expect(s.signed_document_id).not.toBe(i.document_id);
    const before = await docText(i.document_id);
    const after = await docText(s.signed_document_id!);
    // Put the signature area back: the signed copy is then byte for byte the issued letter.
    const restored = after.replace(/<img data-araf-signed="customer"[^>]*>/g, SIGN_CUSTOMER).replace(/<span data-araf-signed="date">[^<]*<\/span>/, SIGN_DATE);
    expect(restored).toBe(before);
    expect(after).toMatch(/<span data-araf-signed="date">\d{2}\/\d{2}\/\d{4}<\/span>/);
    await expect(signOfferOnline(ctx, token, PNG, true)).rejects.toMatchObject({ code: "GATE" });
    expect((await facilityState(db, id, new Date()))!.offer!.label).toMatch(/signed by the customer \(online\)/);
  });

  it("physical signing: the RM uploads the paper-signed copy against the same letter", async () => {
    const id = await atDh();
    await act(id, "APPROVE", {});
    await generateClosingDocuments(id);
    const i = (await currentIssuance(db, id))!;
    const rm = await ctxFor((await db.query("SELECT s.email FROM applications a JOIN staff s ON s.id = a.initiator_id WHERE a.id = $1", [id])).rows[0].email);
    const up = await uploadDocument(rm, { applicationId: id, category: "SIGNED_OFFER", filename: "signed-offer.pdf", data: makePdf("signed offer") });
    const s = (await currentIssuance(db, id))!;
    expect(s).toMatchObject({ id: i.id, signing_method: "PHYSICAL", signed_document_id: up.id });
  });

  it("the bank's template in ARAF is the letter supplied, unchanged outside its fields", async () => {
    const stored = await activeTemplate();
    // The stored template is the source file with the letterhead images inlined; nothing else differs.
    const normalised = stored.replace(/data:image\/jpeg;base64,[A-Za-z0-9+/=]+/g, "IMG").replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, "IMG");
    const src = bankTemplate.replace(/\{\{asset_[a-z]+\}\}/g, "IMG");
    expect(normalised).toBe(src);
  });

  it("delivery confirmations are accepted only when signed by the e-mail provider", () => {
    const secret = `whsec_${Buffer.from("test-secret-123456").toString("base64")}`;
    const body = JSON.stringify({ type: "email.delivered", data: { email_id: "x" } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", Buffer.from("test-secret-123456")).update(`msg_1.${ts}.${body}`).digest("base64");
    expect(verifySvix(secret, "msg_1", ts, body, `v1,${sig}`)).toBe(true);
    expect(verifySvix(secret, "msg_1", ts, body.replace("delivered", "bounced"), `v1,${sig}`)).toBe(false);
    expect(verifySvix(secret, "msg_1", String(Number(ts) - 3600), body, `v1,${sig}`)).toBe(false);
  });

  it("bouquet approval: each approved facility gets its own letter with its own terms, sent only to its own customer", async () => {
    const drive = async (amountKobo: number, email: string) => {
      const id = await createSubmittedCase({ initiator: "RM", amountKobo });
      await db.query("UPDATE application_versions SET data = jsonb_set(data, '{email}', to_jsonb($2::text)) WHERE application_id = $1", [id, email]);
      await act(id, "ENDORSE", {});
      await approveFirstReview(id);
      await act(id, (await appRow(id)).route === 1 ? "APPROVE" : "PROCEED");
      await act(id, "APPROVE"); // Unit Head
      return { id, dh: (await openTaskOf(id)).email! };
    };
    const a = await drive(150_000_000, "first.customer@example.com");
    const b = await drive(200_000_000, "second.customer@example.com");
    const sa = await ctxFor("superadmin@altbank.ng");
    await setSwitch(sa, "BOUQUET_APPROVALS", true, "Risk governance approval recorded for the test");
    await saveBouquetSettings(sa, { eligibleProducts: ["WAKEELBOOST"], maxSize: 30, minInspections: 1, individualReviewAboveKobo: null, maxTotalKobo: null, exclusionDefault: "INDIVIDUAL_REVIEW" }, "Test configuration of bouquet policy");
    const dh = await ctxFor(a.dh);
    const bq = await assembleBouquet(dh);
    const smp = await sampleMember(dh, bq.id);
    await markInspected(dh, smp.memberId, "Documents and assessment consistent.");
    // Nothing is issued before the Divisional Head concurs.
    for (const x of [a, b]) await generateClosingDocuments(x.id);
    expect((await db.query("SELECT count(*)::int AS n FROM offer_issuances")).rows[0].n).toBe(0);
    await concurBouquet(dh, { bouquetId: bq.id, acknowledged: true, expectedCount: 2, expectedTotalKobo: "350000000" });
    for (const x of [a, b]) await generateClosingDocuments(x.id);
    const ia = (await issued(a.id))[0];
    const ib = (await issued(b.id))[0];
    expect(ia.document_id).not.toBe(ib.document_id);
    expect(ia.check_status).toBe("READY");
    expect(ib.check_status).toBe("READY");
    const mails = await customerMails();
    const forA = mails.filter((m) => m.application_id === a.id);
    const forB = mails.filter((m) => m.application_id === b.id);
    expect(forA.map((m) => m.to_addresses)).toEqual([["first.customer@example.com"]]);
    expect(forB.map((m) => m.to_addresses)).toEqual([["second.customer@example.com"]]);
    expect(forA[0].attachment_document_ids).toContain(ia.document_id);
    expect(forA[0].attachment_document_ids).not.toContain(ib.document_id);
    expect(forB[0].attachment_document_ids).toContain(ib.document_id);
  });

  it("TIN is optional: a customer without one still gets the letter, with the TIN left blank", async () => {
    const id = await atDh({ tin: false });
    await act(id, "APPROVE", {});
    await generateClosingDocuments(id);
    const [i] = await issued(id);
    expect(i.check_status).toBe("READY");
    expect(readFields(await activeTemplate(), bodyOf(await docText(i.document_id)))!.values.get("tin")![0]).toBe("");
  });
});
