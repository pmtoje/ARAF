/**
 * Two-level disbursement (Dec 2026), retail. Level 1: DO1 initiates, DO2 approves with Core Banking confirmation.
 * Level 2: RM documents -> PDO -> DO1 initiates final booking -> DO2 approves. Maker-checker by person, cross-zone
 * Disbursement Officers (South <-> North, then the central team), PDO by Super Admin rules, no double counting.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { resetDb } from "./helpers";
import { setCreditBureauForTests } from "@/server/altphones/integrations";
import { TestBureau } from "@/server/demo/altphones-scenario";
import { act, ctxFor, makePdf, openTaskOf } from "@/server/demo/scenario";
import { applyConfig, approveRetailTemplates, createRetailCase, driveBusinessReview, driveCredit, driveToDisbursementCheck, syntheticConfig } from "@/server/demo/retail-scenario";
import { generateClosingDocuments } from "@/server/domain/closing-docs";
import { uploadDocument } from "@/server/domain/documents";
import { addDaysToDateString, lagosDate } from "@/server/time";
import { portfolio, portfolioScope } from "@/server/portfolio";
import { do1Desk, do2Desk, pdoDesk, slaChip } from "@/server/desk";
import { invoiceConfirmationBlocker, pdoConfirmsInvoice } from "@/server/domain/invoice-confirmation";
import { processingDay } from "@/server/domain/cutoff";
import { docsDueAt, invoiceMethod, recordCrms, recordInvoiceConfirmation, remindRmForDocuments } from "@/server/domain/pdo-desk";
import { addPdoRule, createZone, endPdoRule, renameZone, retireZone, routingOverview, setCentralOfficer, setOfficerZone, setTwoLevelEnabled, setZoneStates } from "@/server/domain/disbursement-routing";

const N = (n: number) => n * 100;
const today = () => lagosDate(new Date());

async function addStaff(email: string, name: string, role: string, region: string | null) {
  const id = (await db.query("INSERT INTO staff (email, full_name, region, business_unit, status) VALUES ($1,$2,$3,'Operations','ACTIVE') RETURNING id", [email, name, region])).rows[0].id as string;
  await db.query("INSERT INTO role_assignments (staff_id, role, active) VALUES ($1,$2,true)", [id, role]);
  return id;
}
const app = async (id: string) => (await db.query("SELECT * FROM applications WHERE id = $1", [id])).rows[0];
const upload = async (id: string, email: string, category: string) => uploadDocument(await ctxFor(email), { applicationId: id, category, filename: `${category.toLowerCase()}.pdf`, data: makePdf(category) });

/** A Lagos (South) Vendor Financing request at Disbursement Officer 1. */
async function atDo1() {
  const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
  await approveRetailTemplates();
  await driveBusinessReview(id);
  await driveCredit(id);
  await generateClosingDocuments(id);
  await driveToDisbursementCheck(id);
  return id;
}
const DO1_INIT = { crmsLogged: true, disbursement: { dealNumber: "LD2634100001", ledgerAccount: "1020304050", initiationRef: "INIT-001", remarks: "Pack checked against the offer." } };

beforeEach(async () => {
  await resetDb();
  await db.query("UPDATE disbursement_settings SET two_level_enabled = true WHERE id = 1");
  setCreditBureauForTests(new TestBureau(700));
  await applyConfig("VENDOR_FINANCING", syntheticConfig("VENDOR_FINANCING"));
  // Officers by zone. The seeded synthetic officers form the central team.
  await addStaff("do1.kano@altbank.ng", "Musa Disburse-North", "DISBURSEMENT_OFFICER_1", "KANO");
  await addStaff("do2.kaduna@altbank.ng", "Hauwa Approve-North", "DISBURSEMENT_OFFICER_2", "KADUNA");
  await addStaff("do1.ibadan@altbank.ng", "Tayo Disburse-South", "DISBURSEMENT_OFFICER_1", "OYO");
  await addStaff("do2.lagos@altbank.ng", "Kemi Approve-South", "DISBURSEMENT_OFFICER_2", "LAGOS");
});
afterEach(() => setCreditBureauForTests(undefined));

describe("two-level disbursement", () => {
  it("runs the whole flow with maker-checker at both levels, cross-zone officers and no double counting", async () => {
    const id = await atDo1();
    expect((await app(id)).disbursement_flow).toBe("TWO_LEVEL");
    // A Lagos (South) request goes to a North Disbursement Officer 1.
    expect(await openTaskOf(id)).toMatchObject({ stage: "DISBURSEMENT_CHECK", email: "do1.kano@altbank.ng" });
    // The initiation needs the Core Banking deal number and the ledger account.
    await expect(act(id, "OKAY", { crmsLogged: true, disbursement: { ledgerAccount: "1020304050" } })).rejects.toMatchObject({ fields: { dealNumber: expect.any(String) } });
    await act(id, "OKAY", DO1_INIT);
    expect(await openTaskOf(id)).toMatchObject({ stage: "INITIAL_DISBURSEMENT_APPROVAL", email: "do2.kaduna@altbank.ng" });
    expect((await db.query("SELECT 1 FROM disbursements WHERE application_id = $1", [id])).rowCount).toBe(0); // not disbursed yet

    // DO2 must record the Core Banking confirmation and evidence.
    await expect(act(id, "APPROVE_DISBURSEMENT", { disbursement: { transactionRef: "FT26341ABCD", valueDate: today() } })).rejects.toThrow(/Upload the Core Banking confirmation/);
    await upload(id, "do2.kaduna@altbank.ng", "INITIAL_DISBURSEMENT_EVIDENCE");
    await act(id, "APPROVE_DISBURSEMENT", { disbursement: { transactionRef: "FT26341ABCD", valueDate: today() } });
    const d = (await db.query("SELECT amount_kobo, transaction_ref FROM disbursements WHERE application_id = $1", [id])).rows;
    expect(d).toEqual([{ amount_kobo: String(N(10_000_000)), transaction_ref: "FT26341ABCD" }]);
    // Straight to the Pre-disbursement Officer; the RM is emailed for the documents with a due time.
    expect(await openTaskOf(id)).toMatchObject({ stage: "PDO_REVIEW", email: "pdo@altbank.ng" });
    expect((await db.query("SELECT 1 FROM notification_outbox WHERE kind = 'POST_DISBURSEMENT_REQUIRED' AND application_id = $1", [id])).rowCount).toBe(1);
    expect((await app(id)).post_docs_due_at).not.toBeNull();

    // The RM provides the documents; only the PDO uploads them, and both are needed before verifying.
    await expect(upload(id, "rm.bola@altbank.ng", "ASSET_DELIVERY_FORM")).rejects.toBeTruthy();
    await expect(act(id, "VERIFY_DOCUMENTS", {})).rejects.toThrow(/asset delivery form/);
    const pdo = await ctxFor("pdo@altbank.ng");
    await expect(remindRmForDocuments(await ctxFor("do1.kano@altbank.ng"), id)).rejects.toThrow(/not assigned to you/);
    await remindRmForDocuments(pdo, id);
    await expect(remindRmForDocuments(pdo, id)).rejects.toThrow(/30 minutes/);
    expect((await db.query("SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'POST_DISBURSEMENT_REQUIRED' AND application_id = $1", [id])).rows[0].n).toBe(2);
    await upload(id, "pdo@altbank.ng", "ASSET_DELIVERY_FORM");
    await expect(act(id, "VERIFY_DOCUMENTS", {})).rejects.toThrow(/transaction receipt/);
    await upload(id, "pdo@altbank.ng", "TRANSACTION_RECEIPT");
    // Customer e-mails switched on by the Super Admin, with a customer address on the request.
    await db.query("UPDATE document_settings SET customer_email_enabled = true, customer_email_enabled_at = now() WHERE id = 1");
    await db.query("UPDATE application_versions SET data = data || '{\"email\": \"customer@example.com\"}'::jsonb WHERE id = (SELECT current_version_id FROM applications WHERE id = $1)", [id]);
    await act(id, "VERIFY_DOCUMENTS", { reason: "Signed form and receipt match the facility." });
    // Everyone who worked on the request gets one "Completed" receipt: customer-safe, with no staff names.
    const receipt = (await db.query("SELECT to_addresses, subject, body_html, body_text FROM notification_outbox WHERE application_id = $1 AND kind = 'COMPLETED_RECEIPT'", [id])).rows;
    expect(receipt).toHaveLength(1);
    expect(receipt[0].to_addresses).toEqual(expect.arrayContaining(["rm.bola@altbank.ng", "do1.kano@altbank.ng", "do2.kaduna@altbank.ng", "pdo@altbank.ng"]));
    expect(receipt[0].subject).toMatch(/^Completed · /);
    expect(receipt[0].body_html).toContain("Completed");
    expect(receipt[0].body_html).toContain("FT26341ABCD");
    for (const name of ["Musa Disburse-North", "Hauwa Approve-North", "Pre-disbursement Officer"]) expect(`${receipt[0].body_html}${receipt[0].body_text}`).not.toContain(name);
    expect((await db.query("SELECT count(*)::int AS n FROM notifications WHERE application_id = $1 AND kind = 'COMPLETED_RECEIPT'", [id])).rows[0].n).toBeGreaterThanOrEqual(4);
    // The customer gets their own copy: same receipt, no link into ARAF, not mixed into the staff e-mail.
    expect(receipt[0].to_addresses).not.toContain("customer@example.com");
    const mine = (await db.query("SELECT to_addresses, body_html, body_text FROM notification_outbox WHERE application_id = $1 AND kind = 'COMPLETED_RECEIPT_CUSTOMER'", [id])).rows;
    expect(mine).toHaveLength(1);
    expect(mine[0].to_addresses).toEqual(["customer@example.com"]);
    expect(mine[0].body_html).toContain("Completed");
    expect(`${mine[0].body_html}${mine[0].body_text}`).not.toMatch(/View the request|\/requests\//);
    const subs = (await db.query("SELECT outcome, submitted_by = (SELECT id FROM staff WHERE email = 'pdo@altbank.ng') AS by_pdo FROM post_disbursement_submissions WHERE application_id = $1", [id])).rows;
    expect(subs).toEqual([{ outcome: "VERIFIED", by_pdo: true }]);

    // Level 2: DO1 initiates the final booking, DO2 approves with evidence.
    expect(await openTaskOf(id)).toMatchObject({ stage: "FINAL_BOOKING_INITIATION", email: "do1.kano@altbank.ng" });
    const booking = { bookingRef: "FAC26341001", principalKobo: N(10_000_000), firstDueDate: addDaysToDateString(today(), 30), branchName: "Ikeja", branchCode: "BR001", rmName: "Bola Adisa", daoCode: "DAO001", disbursementLedgerAccount: "Disbursement ledger", ledgerAccountNumber: "1020304050", repaymentMethod: "MONTHLY" as const };
    await act(id, "INITIATE_BOOKING", { facilityBooking: booking });
    expect(await openTaskOf(id)).toMatchObject({ stage: "FINAL_BOOKING_APPROVAL", email: "do2.kaduna@altbank.ng" });
    await expect(act(id, "APPROVE_BOOKING", {})).rejects.toThrow(/Final booking confirmation/);
    await upload(id, "do2.kaduna@altbank.ng", "FINAL_BOOKING_EVIDENCE");
    await act(id, "APPROVE_BOOKING", {});
    const fac = (await db.query("SELECT status, booking_ref FROM facilities WHERE application_id = $1", [id])).rows[0];
    expect(fac).toEqual({ status: "ACTIVE", booking_ref: "FAC26341001" });
    expect((await db.query("SELECT count(*)::int AS n FROM disbursements WHERE application_id = $1", [id])).rows[0].n).toBe(1); // final booking is not a second disbursement
    expect((await openTaskOf(id)).stage).toBe("COMPLETION");
    const legs = (await db.query("SELECT level, status, initiated_by <> approved_by AS separate FROM disbursement_legs WHERE application_id = $1 ORDER BY level", [id])).rows;
    expect(legs).toEqual([{ level: 1, status: "APPROVED", separate: true }, { level: 2, status: "APPROVED", separate: true }]);

    // Completion (Credit Officer 3 closure pack). Vendor Financing has a configured POS deployment task, so the RM
    // completes it; the delivery form already verified by the PDO counts as the delivery evidence.
    await act(id, "COMPLETE_PROCESS", {});
    expect(await openTaskOf(id)).toMatchObject({ stage: "FULFILMENT", email: "rm.bola@altbank.ng" });

    // Reporting counts the initial disbursement once.
    const p = await portfolio(db, await portfolioScope(db, (await db.query("SELECT id FROM staff WHERE email = 'superadmin@altbank.ng'")).rows[0].id), {}, new Date());
    expect(p.facts.filter((f) => f.id === id && f.disbursed)).toHaveLength(1);
  });

  it("the same person can never initiate and approve, even with both roles", async () => {
    const id = await atDo1();
    const kano = (await db.query("SELECT id FROM staff WHERE email = 'do1.kano@altbank.ng'")).rows[0].id;
    await db.query("INSERT INTO role_assignments (staff_id, role, active) VALUES ($1,'DISBURSEMENT_OFFICER_2',true)", [kano]);
    await db.query("UPDATE role_assignments SET active = false WHERE role = 'DISBURSEMENT_OFFICER_2' AND staff_id <> $1", [kano]);
    await act(id, "OKAY", DO1_INIT);
    const t = await openTaskOf(id);
    expect(t.stage).toBe("INITIAL_DISBURSEMENT_APPROVAL");
    expect(t.email).not.toBe("do1.kano@altbank.ng"); // excluded as the initiator: waits unassigned instead
    expect(t.email).toBeNull();
    await expect(db.query("UPDATE disbursement_legs SET status = 'APPROVED', approved_by = initiated_by WHERE application_id = $1", [id])).rejects.toThrow(/check/);
  });

  it("a North request goes to South officers; with nobody in the opposite zone it goes to the central team, never the same zone", async () => {
    // Move the RM's request to the North (Abuja).
    const id = await atDo1();
    expect((await openTaskOf(id)).email).toBe("do1.kano@altbank.ng");
    const id2 = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    await db.query("UPDATE applications SET region = 'FCT (ABUJA)' WHERE id = $1", [id2]);
    await driveBusinessReview(id2);
    await driveCredit(id2);
    await generateClosingDocuments(id2);
    await driveToDisbursementCheck(id2);
    expect((await openTaskOf(id2)).email).toBe("do1.ibadan@altbank.ng");
    // No North DO1 available: the next South request goes to the central team (the seeded officer), not to a South officer.
    await db.query("UPDATE role_assignments SET active = false WHERE staff_id = (SELECT id FROM staff WHERE email = 'do1.kano@altbank.ng')");
    const id3 = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    await driveBusinessReview(id3);
    await driveCredit(id3);
    await generateClosingDocuments(id3);
    await driveToDisbursementCheck(id3);
    expect((await openTaskOf(id3)).email).toBe("do1@altbank.ng");
  });

  it("without a PDO assignment rule the least-loaded Pre-disbursement Officer takes it; it never skips the PDO", async () => {
    await db.query("UPDATE pdo_routing_rules SET active = false");
    const id = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(10_000_000), tenorMonths: 12, incomeBasisKobo: N(10_000_000), proposedMonthlyKobo: N(1_000_000) });
    await approveRetailTemplates();
    await driveBusinessReview(id);
    await driveCredit(id);
    await generateClosingDocuments(id);
    await driveToDisbursementCheck(id, new Date(), { stopAtPdo: true });
    const t = await openTaskOf(id);
    expect(t.stage).toBe("PRE_DISBURSEMENT_REVIEW");
    expect(t.assignee_role).toBe("PRE_DISBURSEMENT_OFFICER");
    expect(t.email).toBeTruthy();
  });

  it("the PDO confirms the invoice by amount band and logs CRMS before DO1; DO1 does not attest CRMS again", async () => {
    const pdoCtx = await ctxFor("pdo@altbank.ng");
    // N10m: a call is enough.
    await db.query("UPDATE vendors SET verification_status = 'PENDING'"); // not yet onboarded: the PDO must call
    const small = await atDo1(); // the driver confirms the invoice, logs CRMS and clears the pack as the PDO
    expect((await openTaskOf(small)).stage).toBe("DISBURSEMENT_CHECK");
    expect((await db.query("SELECT method FROM pre_disbursement_checks WHERE application_id = $1 AND item = 'INVOICE_CONFIRMED'", [small])).rows[0].method).toBe("CALL");
    // DO1 initiates without the CRMS attestation: the PDO logged it.
    await act(small, "OKAY", { disbursement: DO1_INIT.disbursement, withEvidence: false });
    expect((await openTaskOf(small)).stage).toBe("INITIAL_DISBURSEMENT_APPROVAL");

    // N30m: call and email; the pack cannot go to DO1 until every step is done.
    await db.query("UPDATE vendors SET verification_status = 'VERIFIED'"); // the beneficiary must be verified to submit
    const big = await createRetailCase({ channel: "RM", product: "VENDOR_FINANCING", profile: "BUSINESS_OWNER", amountKobo: N(30_000_000), tenorMonths: 12, incomeBasisKobo: N(60_000_000), proposedMonthlyKobo: N(2_900_000), withAfs: true });
    await driveBusinessReview(big);
    await driveCredit(big);
    await generateClosingDocuments(big);
    await db.query("UPDATE vendors SET verification_status = 'PENDING'");
    await driveToDisbursementCheck(big, new Date(), { stopAtPdo: true });
    const pdoId = (await db.query("SELECT id FROM staff WHERE email = 'pdo@altbank.ng'")).rows[0].id;
    await db.query("UPDATE tasks SET assignee_id = $2, assignee_role = 'PRE_DISBURSEMENT_OFFICER', assigned_at = now() WHERE application_id = $1 AND status = 'OPEN'", [big, pdoId]);
    expect((await invoiceMethod(db, await app(big))).method).toBe("CALL_AND_EMAIL");
    await expect(act(big, "CLEAR_PACK", {})).rejects.toThrow(/invoice confirmed with the vendor/);
    await expect(recordInvoiceConfirmation(pdoCtx, big, { remarks: "Called the vendor, confirmed.", emailed: false })).rejects.toMatchObject({ fields: { emailed: expect.any(String) } });
    await recordInvoiceConfirmation(pdoCtx, big, { remarks: "Called the vendor, confirmed; email reply on file.", emailed: true });
    await expect(recordCrms(pdoCtx, big)).rejects.toThrow(/CRMS evidence/);
    await upload(big, "pdo@altbank.ng", "CRMS_EVIDENCE");
    await recordCrms(pdoCtx, big);
    // A return to the RM voids the checks so they are done again on the corrected pack.
    await act(big, "RETURN", { reason: "The invoice on the pack is not the one the vendor confirmed." });
    expect((await openTaskOf(big)).stage).toBe("OFFER_PREPARATION");
    expect((await db.query("SELECT count(*)::int AS n FROM pre_disbursement_checks WHERE application_id = $1 AND voided_at IS NULL", [big])).rows[0].n).toBe(0);

    // An onboarded vendor that is active and verified needs no call.
    const snapVendor = (await db.query("SELECT v.data->'beneficiarySnapshot'->>'vendorId' AS v FROM application_versions v JOIN applications a ON a.current_version_id = v.id WHERE a.id = $1", [small])).rows[0].v;
    if (snapVendor) {
      await db.query("UPDATE vendors SET status = 'ACTIVE', verification_status = 'VERIFIED' WHERE id = $1", [snapVendor]);
      expect((await invoiceMethod(db, await app(small))).method).toBe("NOT_REQUIRED");
    }
  });

  it("RM documents are due 2 hours after disbursement, or 9:00 am the next business day after 5:00 pm", () => {
    const lagos = (iso: string) => new Date(iso + "+01:00");
    expect(docsDueAt(lagos("2026-12-07T11:30:00")).toISOString()).toBe(lagos("2026-12-07T13:30:00").toISOString()); // Monday morning
    expect(docsDueAt(lagos("2026-12-07T16:59:00")).toISOString()).toBe(lagos("2026-12-07T18:59:00").toISOString()); // before 5 pm: 2 hours
    expect(docsDueAt(lagos("2026-12-07T17:00:00")).toISOString()).toBe(lagos("2026-12-08T09:00:00").toISOString()); // 5 pm: next morning
    expect(docsDueAt(lagos("2026-12-11T18:00:00")).toISOString()).toBe(lagos("2026-12-14T09:00:00").toISOString()); // Friday evening: Monday
  });

  it("requests already past the offer pack keep the earlier flow", async () => {
    await db.query("UPDATE disbursement_settings SET two_level_enabled = false WHERE id = 1");
    const id = await atDo1();
    expect((await app(id)).disbursement_flow).toBeNull();
    await act(id, "OKAY", { crmsLogged: true });
    expect((await openTaskOf(id)).stage).toBe("DISBURSEMENT_BOOKING");
  });
  it("only a Super Admin changes routing; every change needs a reason, is audited and takes effect", async () => {
    const admin = await ctxFor("superadmin@altbank.ng");
    const pdo = (await db.query("SELECT id FROM staff WHERE email = 'pdo@altbank.ng'")).rows[0].id as string;
    const pdo2 = await addStaff("pdo.two@altbank.ng", "Second PDO (synthetic)", "PRE_DISBURSEMENT_OFFICER", null);
    await expect(addPdoRule(await ctxFor("rm.bola@altbank.ng"), { kind: "CENTRAL", value: "", staffId: pdo2, reason: "Cover the queue" })).rejects.toThrow(/Super Admin/);
    await expect(addPdoRule(admin, { kind: "CENTRAL", value: "", staffId: pdo2, reason: "" })).rejects.toThrow(/reason/i);
    await expect(addPdoRule(admin, { kind: "CENTRAL", value: "", staffId: (await db.query("SELECT id FROM staff WHERE email = 'rm.bola@altbank.ng'")).rows[0].id, reason: "Not a PDO" })).rejects.toThrow(/Pre-disbursement Officer/);
    // The originating RM's own rule beats the central rule.
    await addPdoRule(admin, { kind: "ORIGINATOR", value: "rm.bola@altbank.ng", staffId: pdo2, reason: "Bola's book sits with the second PDO" });
    await expect(addPdoRule(admin, { kind: "ORIGINATOR", value: "rm.bola@altbank.ng", staffId: pdo2, reason: "Duplicate rule" })).rejects.toThrow(/already exists/);
    const ov = await routingOverview(db);
    expect(ov.rules.map((r) => r.kind)).toEqual(["ORIGINATOR", "CENTRAL"]);
    const id = await atDo1();
    // The originator rule sent the request to the second PDO for the pre-disbursement checks.
    expect((await app(id)).pdo_id).toBe(pdo2);
    // Ending the rule sends the next request to the central PDO.
    await endPdoRule(admin, { id: ov.rules[0].id, reason: "Book moved back to central" });
    expect((await routingOverview(db)).rules.map((r) => r.staff_id)).toEqual([pdo]);
    // Central team and the two-level switch.
    const do1 = (await db.query("SELECT id FROM staff WHERE email = 'do1@altbank.ng'")).rows[0].id as string;
    await setCentralOfficer(admin, { staffId: do1, central: false, reason: "Moving to a zone" });
    expect((await routingOverview(db)).officers.find((o) => o.id === do1)?.central).toBe(false);
    await expect(setCentralOfficer(admin, { staffId: pdo, central: true, reason: "Wrong role" })).rejects.toThrow(/Disbursement Officer/);
    await setTwoLevelEnabled(admin, { enabled: false, reason: "Pause for training" });
    expect((await routingOverview(db)).settings.two_level_enabled).toBe(false);
    const audits = (await db.query("SELECT action FROM audit_events WHERE action IN ('PDO_RULE_ADDED','PDO_RULE_ENDED','DISBURSEMENT_CENTRAL_REMOVED','TWO_LEVEL_DISBURSEMENT_SWITCHED') ORDER BY occurred_at")).rows.map((r) => r.action);
    expect(audits).toEqual(["PDO_RULE_ADDED", "PDO_RULE_ENDED", "DISBURSEMENT_CENTRAL_REMOVED", "TWO_LEVEL_DISBURSEMENT_SWITCHED"]);
  });
  it("the Super Admin names the zones and picks their states; routing follows them and never uses the request's own zone", async () => {
    const admin = await ctxFor("superadmin@altbank.ng");
    const staffId = async (e: string) => (await db.query("SELECT id FROM staff WHERE email = $1", [e])).rows[0].id as string;
    // Seeded with the North / South split used until now.
    expect((await routingOverview(db)).zones.map((z) => z.name)).toEqual(["North", "South"]);
    await expect(createZone(await ctxFor("rm.bola@altbank.ng"), { name: "Lagos Metro", reason: "Split Lagos out" })).rejects.toThrow(/Super Admin/);
    await expect(createZone(admin, { name: "south", reason: "Duplicate name" })).rejects.toThrow(/already a zone/);
    const lagos = await createZone(admin, { name: "Lagos Metro", reason: "Split Lagos out" });
    await setZoneStates(admin, { id: lagos, states: ["LAGOS"], reason: "Lagos is its own zone" });
    await expect(setZoneStates(admin, { id: lagos, states: ["ATLANTIS"], reason: "Typo in the state" })).rejects.toThrow(/Not a state/);
    const south = (await routingOverview(db)).zones.find((z) => z.name === "South")!;
    await renameZone(admin, { id: south.id, name: "South (excluding Lagos)", reason: "Clearer name" });
    const ov = await routingOverview(db);
    expect(ov.zones.map((z) => z.name)).toEqual(["Lagos Metro", "North", "South (excluding Lagos)"]);
    expect(ov.zones.find((z) => z.id === south.id)!.states).not.toContain("LAGOS");
    expect(ov.officers.find((o) => o.email === "do2.lagos@altbank.ng")?.zone?.name).toBe("Lagos Metro");

    // With no North DO1, a Lagos request may now go to the Ibadan officer (another zone), not the central team.
    await db.query("UPDATE role_assignments SET active = false WHERE staff_id = (SELECT id FROM staff WHERE email = 'do1.kano@altbank.ng')");
    const id = await atDo1();
    expect((await openTaskOf(id)).email).toBe("do1.ibadan@altbank.ng");
    // Placing the Ibadan officer in Lagos Metro directly puts them in the request's own zone: central team instead.
    await setOfficerZone(admin, { staffId: await staffId("do1.ibadan@altbank.ng"), zoneId: lagos, reason: "Covers the Lagos desk" });
    const id2 = await atDo1();
    expect((await openTaskOf(id2)).email).toBe("do1@altbank.ng");

    // A zone with states cannot be retired until they move; officers placed in it go back to their state's zone.
    await expect(retireZone(admin, { id: lagos, reason: "Merge back" })).rejects.toThrow(/Move the 1 state/);
    await setZoneStates(admin, { id: south.id, states: [...ov.zones.find((z) => z.id === south.id)!.states, "LAGOS"], reason: "Merge Lagos back" });
    await retireZone(admin, { id: lagos, reason: "Merge back" });
    const after = await routingOverview(db);
    expect(after.zones.map((z) => z.name)).toEqual(["North", "South (excluding Lagos)"]);
    expect(after.officers.find((o) => o.email === "do1.ibadan@altbank.ng")).toMatchObject({ zone_direct: false, zone: { id: south.id } });
    expect(after.unzoned).toEqual([]);
    const audits = (await db.query("SELECT action FROM audit_events WHERE action LIKE 'DISBURSEMENT_%ZONE%' ORDER BY occurred_at")).rows.map((r) => r.action);
    expect(audits).toEqual(["DISBURSEMENT_ZONE_CREATED", "DISBURSEMENT_ZONE_STATES_SET", "DISBURSEMENT_ZONE_RENAMED", "DISBURSEMENT_OFFICER_ZONE_SET", "DISBURSEMENT_ZONE_STATES_SET", "DISBURSEMENT_ZONE_RETIRED"]);
  });
  it("each officer's desk shows only their own work, with 1-hour SLA timers and nothing about routing", async () => {
    const id = await atDo1();
    const staff = async (e: string) => (await db.query("SELECT id FROM staff WHERE email = $1", [e])).rows[0].id as string;
    const now = new Date();
    const d1 = await do1Desk(db, await staff("do1.kano@altbank.ng"), now);
    expect(d1.initial.map((c) => c.appId)).toEqual([id]);
    expect(d1.initial[0].amountKobo).toBe(N(10_000_000));
    await act(id, "OKAY", DO1_INIT);
    const d2 = await do2Desk(db, await staff("do2.kaduna@altbank.ng"), now);
    expect(d2.initial[0]).toMatchObject({ appId: id, progress: "Deal LD2634100001" });
    expect((await do1Desk(db, await staff("do1.kano@altbank.ng"), now)).waiting).toHaveLength(1);
    // Someone else's desk shows nothing of it.
    expect((await do2Desk(db, await staff("do2.lagos@altbank.ng"), now)).initial).toHaveLength(0);
    await upload(id, "do2.kaduna@altbank.ng", "INITIAL_DISBURSEMENT_EVIDENCE");
    await act(id, "APPROVE_DISBURSEMENT", { disbursement: { transactionRef: "FT26341DESK", valueDate: today() } });
    const pd = await pdoDesk(db, await staff("pdo@altbank.ng"), now);
    expect(pd.post).toHaveLength(1);
    expect(pd.post[0]).toMatchObject({ appId: id, ready: false, progress: "Waiting for the RM" });
    expect(pd.tiles.rmOutstanding).toBe(1);
    expect(pd.tiles.sentToday).toBe(1); // the driver cleared the pack as this PDO today
    // For control: no zones, central team, regions or other officers' names anywhere on the desks.
    const text = JSON.stringify([d1, d2, pd]);
    expect(text).not.toMatch(/zone|central|north|south|lagos|kano|kaduna|ibadan|musa|hauwa|tayo|kemi/i);
    // SLA: on time under 45 minutes, due soon to 60, over after.
    const at = (m: number) => new Date(now.getTime() - m * 60_000);
    expect(slaChip(at(10), now).tone).toBe("green");
    expect(slaChip(at(50), now)).toEqual({ timer: "50m · due soon", tone: "amber" });
    expect(slaChip(at(78), now)).toEqual({ timer: "1h 18m · over SLA", tone: "red" });
  });
  it("the PDO replaces Credit Officer 3's pack review and the Invoice Confirmation Officer", async () => {
    const id = await atDo1();
    const stages = (await db.query("SELECT stage FROM tasks WHERE application_id = $1 ORDER BY seq", [id])).rows.map((r) => r.stage);
    expect(stages).not.toContain("CO3_PACK_REVIEW");
    expect(stages.slice(stages.indexOf("OFFER_PREPARATION"))).toEqual(["OFFER_PREPARATION", "PRE_DISBURSEMENT_REVIEW", "DISBURSEMENT_CHECK"]);
    expect(await pdoConfirmsInvoice(db, id)).toBe(true);
    expect(await invoiceConfirmationBlocker(db, id)).toBeNull();
    // The PDO holds the separate evidence of insurance Credit Officer 3 used to.
    const ins = (await db.query("SELECT uploaded_role FROM documents WHERE application_id = $1 AND category = 'INSURANCE_EVIDENCE' AND superseded_at IS NULL", [id])).rows;
    expect(ins).toEqual([{ uploaded_role: "PRE_DISBURSEMENT_OFFICER" }]);
  });

  it("declared public holidays are skipped for the cut-off and the RM's due time", () => {
    const lagos = (iso: string) => new Date(iso + "+01:00");
    const holidays = ["2026-12-25", "2026-12-28"]; // declared by the Super Admin as they come; not a fixed calendar
    // Thursday 24 Dec after 5 pm: Friday 25 is a holiday, then the weekend, then Monday 28 is a holiday too.
    expect(docsDueAt(lagos("2026-12-24T18:00:00"), holidays).toISOString()).toBe(lagos("2026-12-29T09:00:00").toISOString());
    // Disbursed on a holiday morning: due 9:00 am the next business day, not 2 hours later.
    expect(docsDueAt(lagos("2026-12-25T10:00:00"), holidays).toISOString()).toBe(lagos("2026-12-29T09:00:00").toISOString());
    expect(processingDay(lagos("2026-12-24T16:00:00"), "15:00", holidays)).toEqual({ date: "2026-12-29", afterCutoff: true });
    expect(processingDay(lagos("2026-12-24T16:00:00"), "15:00")).toEqual({ date: "2026-12-25", afterCutoff: true });
  });
});
