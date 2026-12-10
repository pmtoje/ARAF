import { checklistStatus, CHECKLIST_LABELS } from "@/server/domain/closing-checklist";
import { ClosingConfirmations } from "./ClosingConfirmations";
import { DocTiles } from "@/components/DocTiles";
import { OtherDocuments } from "@/components/OtherDocuments";
import { InsuranceCard } from "./InsuranceCard";
import { insuranceInstruction } from "@/server/domain/insurance";
import { checklistFor } from "@/lib/approval-checklists";
import { ackSlot, creditExceptionFor, exceptionView, openCreditException } from "@/server/domain/credit-exception";
import { ExceptionAckForm, ExceptionBanner } from "@/components/CreditException";
import { acknowledgeExceptionAction } from "../retail-actions";
import { EMPLOYMENT_STATUSES, SALARY_FREQUENCIES, label } from "@/lib/customer-types";
import { currentPhotoReview, MIN_SKIP_REASON, photoSkips } from "@/server/domain/photo-review";
import { retailCreditStatus } from "@/server/domain/retail-credit";
import { PhotoVerification } from "./PhotoVerification";
import { CreditSummary } from "@/components/CreditCheckPanel";
import type { CreditCheckRow } from "@/server/credit/seedfi";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, Circle } from "lucide-react";
import { db } from "@/server/db";
import type { getCase } from "@/server/domain/views";
import { CATEGORY_LABEL } from "@/server/domain/documents";
import { ACTION_LABELS, STAGE_LABELS, stageLabel, type Stage, type TaskAction } from "@/server/domain/stages";
import { ROLE_LABELS, type Role } from "@/server/domain/roles";
import { configById, configGaps, effectiveConfig, gapsBlocking, profileRules, structureRules, PROFILE_LABELS, STRUCTURE_LABELS, INSURANCE_LABELS, DSR_DENOMINATOR_LABELS, ANNUAL_DENOMINATORS, FULFILMENT_LABELS, roleLabel, type CustomerProfile, type StructureCode, type FulfilmentKind } from "@/server/domain/products";
import { retailDataSchema } from "@/server/domain/retail-data";
import { PROPOSAL_FIELDS, approvedRetailAssessment, creditReviewPending, preliminaryOk, unitHeadApprovalBeforeCredit } from "@/server/domain/retail";
import { amountCeiling, amountProposals, monthlyKobo } from "@/server/domain/amount-proposals";
import { preSteps } from "@/server/domain/pdo-desk";
import { twoLevelView } from "@/server/domain/two-level";
import { retailTemplate } from "@/server/domain/retail-offer";
import { facilityPosition, paymentPosition, beneficiaryRevalidation, type FacilityRow } from "@/server/domain/retail-ops";
import { checkPhotos } from "@/server/domain/doc-matrix";
import type { AffordabilityOutput, AffordabilityInput } from "@/server/domain/affordability";
import type { BeneficiarySnapshot } from "@/server/domain/vendors";
import type { AppRow } from "@/server/domain/assignment";
import { formatKobo, koboToNairaString } from "@/server/money";
import { formatLagos, lagosDate, addDaysToDateString } from "@/server/time";
import { maskWithLast4 } from "@/server/mask";
import { UploadPanel } from "@/components/UploadPanel";
import { currentAnalysis } from "@/server/domain/statement-analysis";
import { savedIntelligence } from "@/server/domain/financial-intelligence";
import { savedRecommendation } from "@/server/domain/credit-recommendation";
import { verifiedDefaults } from "./FinancialIntelligence";
import { analysisFreshness, reviewsFor } from "@/server/domain/fi-governance";
import { reviewView } from "@/server/domain/intelligence-review";
import { CrmsOkay, GenerateOffer, ReasonButton, RevealIdentifiers, TaskButton } from "./CaseClient";
import { AmountDecisionForm, ContractSubmit, BookFacilityForm, DisbursementStepForm, BusinessDecisionForm, DocReview, ExceptionDecision, FinalAssessmentForm, FulfilmentForm, OfferPackDetailsForm, PaymentEventForm, ProposeAmountForm, ReasonForm, ServicingForms } from "./RetailClient";

type Case = Awaited<ReturnType<typeof getCase>>;
const k2s = (k: number | string | null | undefined) => (k === null || k === undefined || k === "" ? "" : koboToNairaString(Number(k)).replace(/\.00$/, ""));

export const RETAIL_MILESTONES: { label: string; stages: Stage[] }[] = [
  { label: "Initiation", stages: ["DRAFT", "INITIATOR_CORRECTION"] },
  { label: "Business review", stages: ["BUSINESS_ENDORSEMENT", "MO_HEAD_REVIEW", "OSS_REVIEW", "TEAM_LEAD_REVIEW", "HRS_REVIEW", "HEAD_OF_UNIT_APPROVAL"] },
  { label: "Credit", stages: ["CX_CREDIT_REVIEW", "FIRST_CREDIT_REVIEW", "CREDIT_CORRECTION", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW", "AMOUNT_CONFIRMATION"] },
  { label: "Offer & contract", stages: ["OFFER_PREPARATION"] },
  { label: "Pre-disbursement & booking", stages: ["DISBURSEMENT_CHECK", "DISBURSEMENT_CORRECTION", "DISBURSEMENT_BOOKING"] },
  { label: "Post-disbursement", stages: ["FULFILMENT", "COMPLETION", "DISBURSEMENT_CONFIRMATION", "DISBURSEMENT_CLOSURE"] },
  { label: "Completed", stages: ["COMPLETED"] },
];

/** KYC information the Team Lead reviews for Vendor Financing (within existing access permissions). */
async function KycReview({ c, b }: { c: Case; b: Awaited<ReturnType<typeof retailBits>> }) {
  const { app, data } = b;
  const credit = await retailCreditStatus(db, app.id, new Date());
  const rm = (await db.query<{ full_name: string }>("SELECT full_name FROM staff WHERE id = $1", [app.initiator_id])).rows[0]?.full_name ?? "—";
  const vendor = data.vendorId ? (await db.query<{ name: string }>("SELECT name FROM vendors WHERE id = $1", [data.vendorId])).rows[0]?.name ?? null : null;
  const docs = c.documents.filter((d) => !d.superseded_at);
  return (
    <section key="kyc" className="summary-box" aria-labelledby="h-kyc">
      <h3 id="h-kyc" style={{ marginTop: 0 }}>Customer and business KYC</h3>
      <dl className="review-list small">
        <div><dt>Customer</dt><dd>{data.customerName || app.customer_name || "—"}{data.businessName ? ` trading as ${data.businessName}` : ""}</dd></div>
        <div><dt>BVN and credit check</dt><dd>{credit.length ? credit.map((p) => `${p.label}: BVN ending ${p.bvnLast4 ?? "—"} · ${p.latest ? (p.latest.status === "COMPLETED" ? `SeedFi ${p.latest.outcome} (score ${p.latest.score}) on ${formatLagos(p.latest.created_at)}` : "SeedFi unavailable") : "no SeedFi check recorded"}`).join("; ") : "—"}</dd></div>
        <div><dt>Business address</dt><dd>{data.businessAddress || "—"}</dd></div>
        <div><dt>Sector</dt><dd>{data.businessSector || "—"}</dd></div>
        <div><dt>Vendor / supplier</dt><dd>{vendor ?? "—"}</dd></div>
        <div><dt>DAO code</dt><dd>{data.daoCode || "—"}</dd></div>
        <div><dt>Relationship Manager</dt><dd>{rm} · {formatKobo(Number(app.requested_amount_kobo ?? 0))}{data.tenorMonths ? ` over ${data.tenorMonths} months` : ""}{data.purpose ? ` · ${data.purpose}` : ""}</dd></div>
        <div><dt>Supporting documents</dt><dd>{docs.length} on file (see Documents)</dd></div>
      </dl>
      <p className="small muted" style={{ margin: 0 }}>A good credit score does not override an unresolved identity mismatch: return the request if the customer&apos;s identity details do not agree.</p>
    </section>
  );
}

function Check({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <li>
      <span className={`tick ${ok ? "ok" : "no"}`} aria-hidden="true">{ok ? <CheckCircle2 className="icon" /> : <Circle className="icon" />}</span>
      <span>{children}</span>
      <span className="sr-only">{ok ? "(done)" : "(outstanding)"}</span>
    </li>
  );
}
function Blocked({ children }: { children: React.ReactNode }) {
  return (
    <p className="blocked" style={{ margin: 0 }}>
      <AlertTriangle className="icon" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

async function retailBits(c: Case) {
  const app = c.app as AppRow & { lock_version: number };
  const versionData = c.version?.data ?? c.working?.data ?? {};
  const data = retailDataSchema.parse(versionData);
  const ben = (versionData as { beneficiarySnapshot?: BeneficiarySnapshot | null }).beneficiarySnapshot ?? null;
  const cfg = app.product_config_id ? await configById(db, app.product_config_id) : await effectiveConfig(db, app.product_code!, new Date());
  const rules = cfg ? profileRules(cfg.config, app.customer_profile) : null;
  const st = structureRules(rules, app.financing_structure);
  const assessments = (await db.query("SELECT ra.*, s.full_name AS assessor_name FROM retail_assessments ra JOIN staff s ON s.id = ra.assessor_id WHERE application_id = $1 ORDER BY created_at DESC", [app.id])).rows;
  const prelim = assessments.find((a: { kind: string; superseded_at: Date | null }) => a.kind === "PRELIMINARY" && !a.superseded_at) ?? null;
  const final = assessments.find((a: { kind: string; superseded_at: Date | null }) => a.kind === "FINAL" && !a.superseded_at) ?? null;
  const proposal = (await db.query("SELECT p.*, s.full_name AS author_name FROM credit_proposals p JOIN staff s ON s.id = p.author_id WHERE application_id = $1 ORDER BY version_no DESC LIMIT 1", [app.id])).rows[0] ?? null;
  const exceptions = (await db.query("SELECT pe.*, r.full_name AS requested_by_name, d.full_name AS decided_by_name FROM policy_exceptions pe JOIN staff r ON r.id = pe.requested_by LEFT JOIN staff d ON d.id = pe.decided_by WHERE application_id = $1 ORDER BY requested_at", [app.id])).rows;
  const facility = (await db.query<FacilityRow>("SELECT * FROM facilities WHERE application_id = $1", [app.id])).rows[0] ?? null;
  const fulfilment = (await db.query("SELECT f.*, s.full_name AS completed_by_name FROM fulfilment_tasks f LEFT JOIN staff s ON s.id = f.completed_by WHERE application_id = $1 ORDER BY created_at", [app.id])).rows;
  return { app, data, ben, cfg, rules, st, prelim, final, assessments, proposal, exceptions, facility, fulfilment };
}

function AssessmentSummary({ out, title, meta }: { out: AffordabilityOutput; title: string; meta: string }) {
  return (
    <div className="card">
      <div className="card-head">
        <h2>{title}</h2>
        <span className={`badge ${out.result === "PASS" ? "badge-green" : out.result === "FAIL" ? "badge-red" : "badge-warn"}`}>{out.result}</span>
      </div>
      <div className="metric-grid">
        <div className="metric"><div className="k">DSR (threshold {out.dsr?.maxPercent ?? "—"}%)</div><div className="v">{out.dsr ? `${out.dsr.percent}%` : "—"}</div></div>
        <div className="metric"><div className="k">Proposed monthly obligation</div><div className="v">{out.proposedMonthlyDisplay ?? "—"}</div><div className="small muted">{out.obligationSource === "INITIATOR_ESTIMATE" ? "initiator estimate" : out.obligationSource === "CALCULATED_FROM_TERMS" ? "calculated from terms" : ""}</div></div>
        <div className="metric"><div className="k">Existing obligations / month</div><div className="v">{formatKobo(out.existingMonthlyKobo)}</div></div>
        <div className="metric"><div className="k">Total payable</div><div className="v">{out.totalPayableKobo !== null ? formatKobo(out.totalPayableKobo) : "—"}</div></div>
      </div>
      <table className="kv" style={{ marginTop: 12 }}>
        <tbody>
          <tr><th>Structure · rate</th><td>{out.structureLabel ?? "—"} · {out.rateLabel ?? "—"}</td></tr>
          <tr><th>Insurance</th><td>{out.insurance ?? "not configured"}</td></tr>
          {out.dsr && <tr><th>DSR denominator</th><td>{out.dsr.denominatorLabel}: {formatKobo(out.dsr.denominatorKobo)}</td></tr>}
          {out.cap?.applies && <tr><th>Principal-to-turnover cap (separate rule)</th><td>{out.cap.percent}% of maximum {out.cap.maxPercent}%</td></tr>}
          {out.chargesKobo > 0 && <tr><th>Applicable charges</th><td>{formatKobo(out.chargesKobo)}</td></tr>}
        </tbody>
      </table>
      <h3 style={{ marginTop: 12 }}>Formula and inputs</h3>
      <ol className="small formula">{out.formula.map((f) => <li key={f}>{f}</li>)}</ol>
      <ul className="checklist">{out.checks.map((c) => <Check key={c.rule} ok={c.pass}>{c.rule}: {c.detail}</Check>)}</ul>
      {out.blockedReasons.length > 0 && <Blocked>{out.blockedReasons.join(" ")}</Blocked>}
      {out.schedule.length > 0 && <p className="small muted">Schedule: {out.schedule.length} instalments of {formatKobo(out.schedule[0].amountKobo)}{out.schedule.at(-1)!.amountKobo !== out.schedule[0].amountKobo ? ` (final ${formatKobo(out.schedule.at(-1)!.amountKobo)})` : ""}.</p>}
      <p className="small muted" style={{ margin: 0 }}>{meta}</p>
    </div>
  );
}

/** The CX Credit Reviewer's recorded recommendation/decision comments, shown on the request for everyone with access. */
export function CxReviewComments({ c }: { c: Case }) {
  const comments = c.decisions.filter(
    (d: { stage: string; actor_role?: string | null; action: string; reason: string | null; invalidated_at: Date | null }) =>
      (d.stage === "CX_CREDIT_REVIEW" || d.actor_role === "CX_CREDIT_REVIEWER") && !!d.reason?.trim() && !d.invalidated_at,
  );
  if (!comments.length) return null;
  return (
    <div className="card">
      <h2>CX credit review comments</h2>
      <p className="small muted" style={{ marginTop: 0 }}>
        Comments recorded by the CX Credit Reviewer when the request was reviewed.
      </p>
      <ul className="closing-list">
        {comments.map((d: { id: string; action: string; reason: string; actor_name: string; created_at: Date }) => {
          const positive = d.action === "RECOMMEND" || d.action === "APPROVE" || d.action === "ENDORSE";
          const correction = ["RETURN", "REQUEST_INITIATOR", "SEND_FOR_CORRECTION"].includes(d.action);
          return (
            <li key={d.id}>
              <span className="closing-body">
                <span>
                  <strong>{d.actor_name}</strong>{" "}
                  <span className={`badge ${positive ? "badge-green" : correction ? "badge-warn" : "badge-red"}`}>{ACTION_LABELS[d.action as TaskAction] ?? d.action}</span>{" "}
                  <span className="small muted">{formatLagos(d.created_at)}</span>
                </span>
                <p style={{ whiteSpace: "pre-wrap", margin: "6px 0 0" }}>{d.reason}</p>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export async function RetailOverview({ c }: { c: Case }) {
  const b = await retailBits(c);
  const { app, data, ben, rules, st } = b;
  const name = (id: string | null) => (id ? c.people[id] ?? "—" : "—");
  const ppl = (await db.query("SELECT id, full_name FROM staff WHERE id = ANY($1::uuid[])", [[app.assigned_rm_id, app.oss_reviewer_id, app.team_lead_id, app.hrs_id, app.hou_id].filter(Boolean)])).rows;
  const nm = (id: string | null) => (id ? ppl.find((p: { id: string }) => p.id === id)?.full_name ?? name(id) : "—");
  const loc = app.location_snapshot as { outletName?: string; outletType?: string; city?: string; state?: string } | null;
  const out = b.prelim?.outputs as AffordabilityOutput | undefined;
  const skips = await photoSkips(db, app.id);
  const photoNow = await currentPhotoReview(db, app.id);
  const exc = await creditExceptionFor(db, app.id);
  return (
    <div className="stack">
      {exc && exc.status !== "SUPERSEDED" && <ExceptionBanner e={exceptionView(exc)} heading={app.stage === "TEAM_LEAD_REVIEW" ? "CREDIT SCORE EXCEPTION — SEEDFI LOW SCORE" : "CREDIT SCORE EXCEPTION — REQUIRES ATTENTION"} />}
      {app.suspended_at && <div className="alert alert-warn"><AlertTriangle className="icon" aria-hidden="true" /> Suspended: {app.suspension_reason}</div>}
      {skips.map((k, i) => (
        <div key={i} className="alert alert-warn" role="note">
          <AlertTriangle className="icon" aria-hidden="true" />
          <span>
            <strong>Business Photograph Not Uploaded.</strong> Team Lead {k.team_lead} skipped the business photograph on {formatLagos(k.decided_at)}. Reason: “{k.skip_reason}”. This is not a rejection; take it into account in your decision.
          </span>
        </div>
      ))}
      {photoNow?.decision === "UPLOADED" && <p className="small" style={{ margin: 0 }}><span className="badge badge-green">Business photograph uploaded by the Team Lead</span> {formatLagos(photoNow.decided_at)} · see Documents</p>}
      <div className="metric-grid">
        <div className="metric"><div className="k">Requested (submitted)</div><div className="v">{formatKobo(app.requested_amount_kobo)}</div></div>
        <div className="metric"><div className="k">Structure · rate</div><div className="v v-text">{st ? `${STRUCTURE_LABELS[st.code]} ${st.ratePercent ?? "—"}%` : "—"}</div></div>
        <div className="metric"><div className="k">Preliminary DSR</div><div className="v">{out?.dsr ? `${out.dsr.percent}%` : "—"}</div><div className="small muted">threshold {rules?.dsr.maxPercent ?? "—"}%</div></div>
        <div className="metric"><div className="k">Insurance</div><div className="v v-text">{st?.insuranceBearer ? INSURANCE_LABELS[st.insuranceBearer] : "Not configured"}</div></div>
      </div>
      <CxReviewComments c={c} />
      <div className="card">
        <div className="card-head">
          <h2>Customer</h2>
          <RevealIdentifiers applicationId={app.id} />
        </div>
        <table className="kv">
          <tbody>
            <tr><th>Customer category</th><td><span className={`badge ${app.customer_profile === "SALARY_EARNER" ? "badge-blue" : ""}`}>{PROFILE_LABELS[app.customer_profile as CustomerProfile]}</span></td></tr>
            <tr><th>Product</th><td>{app.product_label} · {app.applicant_type.toLowerCase()}</td></tr>
            <tr><th>Customer</th><td>{app.customer_name}</td></tr>
            <tr><th>DAO code</th><td>{data.daoCode || "—"}</td></tr>
            {app.applicant_type !== "INDIVIDUAL" && <tr><th>CAC registration</th><td className="mono">{data.registrationNumber}</td></tr>}
            <tr><th>Phone · email</th><td className="mono">{data.phone}{data.email ? ` · ${data.email}` : ""}</td></tr>
            <tr><th>{app.customer_profile === "SALARY_EARNER" ? "Customer address" : "Business address"}</th><td>{data.businessAddress || "—"}</td></tr>
            {app.applicant_type !== "LIMITED" && <tr><th>BVN</th><td className="mono">{c.masked.bvn} <span className="small muted">(format checked; not verified)</span></td></tr>}
            {app.applicant_type === "LIMITED" && <tr><th>Directors</th><td>{c.directors.map((d: { id: string; full_name: string; bvn_last4: string }) => <div key={d.id}>{d.full_name} · <span className="mono">{maskWithLast4(d.bvn_last4)}</span></div>)}</td></tr>}
            {app.customer_profile === "SALARY_EARNER" ? (
              <tr><th>Employment</th><td>{data.employerName}{data.jobTitle ? `, ${data.jobTitle}` : ""}{data.employmentStatus ? ` · ${label(EMPLOYMENT_STATUSES, data.employmentStatus)}` : ""} · salary {formatKobo(data.statedMonthlySalaryKobo)}{data.salaryFrequency ? ` (${label(SALARY_FREQUENCIES, data.salaryFrequency).toLowerCase()})` : ""} · {data.salaryHistory.length} months recorded</td></tr>
            ) : (
              <tr><th>Business</th><td>{data.businessSector}{data.yearsInOperation !== null ? ` · ${data.yearsInOperation} years` : ""} · turnover {formatKobo(data.statedMonthlyTurnoverKobo)} / month</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Facility and beneficiary</h2>
        <table className="kv">
          <tbody>
            <tr><th>Requested amount · tenor</th><td className="tnum"><strong>{formatKobo(data.requestedAmountKobo)}</strong> · {data.tenorMonths} months</td></tr>
            <tr><th>Purpose</th><td>{data.purpose || "—"}</td></tr>
            {data.assetDescription && <tr><th>Asset</th><td>{data.assetDescription} · {formatKobo(data.assetCostKobo)}</td></tr>}
            {data.deliveryAddress && <tr><th>Delivery / installation address</th><td>{data.deliveryAddress}</td></tr>}
            <tr><th>Existing obligations</th><td>{data.existingObligations.length ? data.existingObligations.map((o) => `${o.lender} ${formatKobo(o.monthlyRepaymentKobo)}`).join("; ") : "None declared"}</td></tr>
            <tr>
              <th>Vendor and beneficiary</th>
              <td>
                {ben ? (
                  <>
                    <strong>{ben.vendorName}</strong>{ben.vendorEmail ? ` · ${ben.vendorEmail}` : ""}
                    <div><span className="mono">{ben.institutionName} · {ben.accountNumber}</span> · {ben.accountName}</div>
                    <div className="small muted">Snapshot at submission ({formatLagos(ben.capturedAt)}); verification: {ben.verificationStatus.toLowerCase()} ({ben.verificationMethod?.toLowerCase().replace("_", " ") ?? "—"}){ben.paymentSupported ? "" : " · payment route not supported by provider"}</div>
                  </>
                ) : (
                  "Captured at submission"
                )}
              </td>
            </tr>
            <tr>
              <th>Customer repayment account</th>
              <td>
                {(() => {
                  const ra = app.repayment_account as { bankName?: string; accountNumber?: string; accountName?: string; branch?: string; townCity?: string } | null;
                  if (!ra?.accountNumber) return <span className="muted">Not recorded yet</span>;
                  return (
                    <>
                      <span className="mono">{ra.bankName} · {ra.accountNumber}</span> · {ra.accountName}
                      {ra.branch || ra.townCity ? <div className="small muted">{[ra.branch, ra.townCity].filter(Boolean).join(", ")}</div> : null}
                    </>
                  );
                })()}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Ownership and review route</h2>
        <table className="kv">
          <tbody>
            <tr><th>Initiator</th><td>{name(app.initiator_id)} ({ROLE_LABELS[app.initiator_role as Role]}{app.team ? `, team ${app.team}` : ""})</td></tr>
            {(() => {
              const o = (app as { originator?: { daoCode: string; branchCode: string | null; email: string } | null }).originator;
              return o ? (
                <tr>
                  <th>Booking attribution</th>
                  <td>
                    DAO <span className="mono">{o.daoCode}</span>
                    {" · "}
                    {o.branchCode ? <>Branch <span className="mono">{o.branchCode}</span></> : <span className="muted">No branch recorded</span>}
                    {" · "}
                    {o.email}
                  </td>
                </tr>
              ) : null;
            })()}
            {app.initiator_role === "DELIGHT_OFFICER" && <tr><th>Assigned RM</th><td>{nm(app.assigned_rm_id)}</td></tr>}
            {loc?.outletName && <tr><th>Originating outlet</th><td>{loc.outletName} ({loc.outletType?.toLowerCase()}), {loc.city}, {loc.state}</td></tr>}
            {app.initiator_role === "DELIGHT_OFFICER" && <tr><th>Outlet Service Supervisor</th><td>{nm(app.oss_reviewer_id)}</td></tr>}
            <tr><th>Team Lead</th><td>{nm(app.team_lead_id)}</td></tr>
            <tr><th>Head of Retail Sales</th><td>{nm(app.hrs_id)}</td></tr>
            <tr><th>Head of Unit</th><td>{b.cfg?.config.businessReview.headOfUnitStage === "DISTINCT" ? nm(app.hou_id) : "Not required by configuration"}</td></tr>
            <tr><th>Credit route · reviewers</th><td>{app.route ? `Route ${app.route}` : "after business approval"} · {name(app.first_reviewer_id)} / {name(app.second_reviewer_id)}</td></tr>
            <tr><th>Configuration</th><td>Version {b.cfg?.version ?? "—"} (pinned at submission)</td></tr>
          </tbody>
        </table>
      </div>
      {b.proposal && (
        <details className="card">
          <summary style={{ cursor: "pointer", fontWeight: 700 }}>Credit proposal v{b.proposal.version_no} · {b.proposal.author_name} · {formatLagos(b.proposal.created_at)}</summary>
          <div className="stack" style={{ marginTop: 10 }}>
            {PROPOSAL_FIELDS.map((f) => (
              <div key={f.key}>
                <strong className="small">{f.label}</strong>
                <p style={{ margin: "2px 0 0", whiteSpace: "pre-wrap" }}>{(b.proposal.content as Record<string, string>)[f.key] || "—"}</p>
              </div>
            ))}
          </div>
        </details>
      )}
      {b.exceptions.length > 0 && (
        <div className="card">
          <h2>Exceptions</h2>
          <ul className="small">
            {b.exceptions.map((e: { id: string; type: string; status: string; reason: string; requested_by_name: string; decided_by_name: string | null; decision_note: string | null; approver_role: string }) => (
              <li key={e.id}>
                <strong>{e.type}</strong> <span className="badge">{e.status.toLowerCase()}</span> · requested by {e.requested_by_name}: {e.reason}. Authority: {roleLabel(e.approver_role)}.{e.decided_by_name ? ` Decided by ${e.decided_by_name}: ${e.decision_note}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      {b.facility && <FacilityCard facility={b.facility} fulfilment={b.fulfilment} />}
    </div>
  );
}

async function FacilityCard({ facility, fulfilment }: { facility: FacilityRow; fulfilment: { kind: FulfilmentKind; status: string; completed_by_name: string | null; completed_at: Date | null; note: string | null }[] }) {
  const pos = await facilityPosition(db, facility.id, lagosDate(new Date()));
  const pay = await paymentPosition(db, facility.id, Number(facility.principal_kobo));
  return (
    <div className="card">
      <h2>Facility, payment and fulfilment</h2>
      <div className="state-row">
        <span>Facility <span className="badge badge-blue">{facility.status.toLowerCase().replace("_", " ")}</span></span>
        <span>Payment <span className="badge">{facility.payment_status.toLowerCase()}</span></span>
        <span>Fulfilment <span className="badge">{facility.fulfilment_status.toLowerCase().replace("_", " ")}</span></span>
      </div>
      <table className="kv">
        <tbody>
          <tr><th>Facility reference</th><td className="mono">{facility.booking_ref} · booked {formatLagos(facility.booked_at)}</td></tr>
          <tr><th>Principal · total payable</th><td className="tnum">{formatKobo(facility.principal_kobo)} · {formatKobo(facility.total_payable_kobo)}</td></tr>
          <tr><th>Payments confirmed (net)</th><td className="tnum">{formatKobo(pay.netKobo)}{pay.pendingRefs.length ? ` · uncertain: ${pay.pendingRefs.join(", ")}` : ""}</td></tr>
          <tr><th>Repaid · outstanding</th><td className="tnum">{formatKobo(pos.paidKobo)} · {formatKobo(pos.outstandingKobo)}</td></tr>
          <tr><th>Overdue</th><td className="tnum">{pos.overdueKobo ? `${formatKobo(pos.overdueKobo)} (${pos.daysPastDue} days past due)` : "None"}</td></tr>
          <tr><th>Next due</th><td>{pos.nextDue ? `${pos.nextDue.dueDate} · ${formatKobo(pos.nextDue.amountKobo)}` : "—"}</td></tr>
        </tbody>
      </table>
      {fulfilment.length > 0 && (
        <ul className="checklist">
          {fulfilment.map((f) => (
            <Check key={f.kind} ok={f.status === "DONE"}>
              {FULFILMENT_LABELS[f.kind]}{f.status === "DONE" ? ` · ${f.completed_by_name}, ${formatLagos(f.completed_at)}: ${f.note}` : " · open"}
            </Check>
          ))}
        </ul>
      )}
    </div>
  );
}

export async function RetailAssessmentTab({ c }: { c: Case }) {
  const b = await retailBits(c);
  return (
    <div className="stack">
      {b.final ? <AssessmentSummary out={b.final.outputs} title="Final credit assessment" meta={`${b.final.engine_version} · configuration v${b.final.rules.configVersion} · ${b.final.assessor_name} · ${formatLagos(b.final.created_at)}`} /> : <div className="card"><p className="muted" style={{ margin: 0 }}>The final assessment is recorded by the first credit reviewer.</p></div>}
      {b.prelim && <AssessmentSummary out={b.prelim.outputs} title="Preliminary assessment (at submission)" meta={`${b.prelim.engine_version} · configuration v${b.prelim.rules.configVersion} · ${b.prelim.assessor_name} · ${formatLagos(b.prelim.created_at)}`} />}
      {b.assessments.filter((a: { superseded_at: Date | null }) => a.superseded_at).length > 0 && (
        <details className="card">
          <summary style={{ cursor: "pointer", fontWeight: 700 }}>Superseded assessments (kept for audit)</summary>
          <ul className="small">
            {b.assessments.filter((a: { superseded_at: Date | null }) => a.superseded_at).map((a: { id: string; kind: string; result: string; created_at: Date; superseded_at: Date; outputs: AffordabilityOutput }) => (
              <li key={a.id}>{a.kind.toLowerCase()} · {a.result} · DSR {a.outputs.dsr?.percent ?? "—"}% · {formatLagos(a.created_at)} (superseded {formatLagos(a.superseded_at)})</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function retailDocReviewable(stage: string) {
  return ["OSS_REVIEW", "TEAM_LEAD_REVIEW", "HRS_REVIEW", "HEAD_OF_UNIT_APPROVAL", "FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "CO3_PACK_REVIEW", "DISBURSEMENT_CHECK", "DISBURSEMENT_CORRECTION", "COMPLETION"].includes(stage);
}
export { DocReview };

/** Retail action panel. Returns null for stages handled by the shared panel (CO3 pack review, disbursement correction, completion). */
export async function RetailActionPanel({ c, task, doneHref }: { c: Case; task: NonNullable<Case["openTask"]>; doneHref: string }) {
  const stage = task.stage as Stage;
  if (["CO3_PACK_REVIEW", "DISBURSEMENT_CORRECTION", "COMPLETION", "DISBURSEMENT_CONFIRMATION", "DISBURSEMENT_CLOSURE"].includes(stage)) return null;
  const b = await retailBits(c);
  const { app, rules } = b;
  const hidden = { taskId: task.id, lockVersion: String(app.lock_version) };
  // Verification checklist for a positive decision at this stage (null when none applies).
  const verifyFor = (action: string, label: string) => {
    const checklist = checklistFor({ kind: "APPLICATION", stage: task.stage, action, policy: app.approval_policy ?? null, workflow: app.workflow });
    return checklist ? { checklist, reference: app.ref, actionLabel: label, viewedVersion: app.lock_version } : undefined;
  };
  const docs = c.documents.filter((d) => !d.superseded_at && d.scan_status === "CLEAN");
  const has = (cat: string) => docs.some((d) => d.category === cat);
  const body: React.ReactNode[] = [];
  const secondary: [string, string, boolean][] = [];
  const openCorrection = c.corrections.filter((x: { resolved_at: Date | null }) => !x.resolved_at).at(-1);
  const lastRework = (c.corrections as unknown as { rework_note?: string | null; rework_note_at?: Date | null }[]).filter((x) => x.rework_note).at(-1);
  const now = new Date();
  const effective = app.product_code ? await effectiveConfig(db, app.product_code, now) : null;
  const gapsNow = effective ? configGaps(effective.config, { profile: app.customer_profile as CustomerProfile, structure: app.financing_structure }) : [];
  if (app.suspended_at) body.push(<Blocked key="susp">Suspended: {app.suspension_reason}. Actions are paused.</Blocked>);
  // ARAF Intelligence can require the RM to explain a point. No approver can move the request until the RM
  // answers, so say so here (the RM sees the form in the ARAF Intelligence tab, not this "waiting" notice).
  const intelView = app.workflow === "RETAIL" && task.assignee_id !== app.initiator_id ? await reviewView(db, app.id, task.assignee_id) : null;
  const openIntelJustify = intelView ? intelView.review.items.filter((i) => i.kind === "JUSTIFY" && !intelView.answers[i.key]) : [];
  if (openIntelJustify.length) {
    body.push(
      <div key="intel-wait" className="alert alert-warn" role="status">
        <AlertTriangle className="icon" aria-hidden="true" />
        <span>
          <strong>Waiting for the RM to justify {openIntelJustify.length} ARAF Intelligence point{openIntelJustify.length === 1 ? "" : "s"} before this request can move.</strong>{" "}
          {openIntelJustify.map((i) => i.title).join("; ")}. <Link href={`/requests/${app.id}?tab=intelligence`}>Open the ARAF Intelligence report</Link>.
        </span>
      </div>,
    );
  }
  const openExc = await openCreditException(db, app.id);
  if (openExc && ackSlot(openExc, stage)) {
    body.push(
      <div key="exc" className="stack">
        <ExceptionBanner e={exceptionView(openExc)} heading={stage === "TEAM_LEAD_REVIEW" ? "CREDIT SCORE EXCEPTION — SEEDFI LOW SCORE" : "CREDIT SCORE EXCEPTION — REQUIRES ATTENTION"} />
        <ExceptionAckForm applicationId={app.id} action={acknowledgeExceptionAction} />
      </div>,
    );
  }
  if (openCorrection && ["CREDIT_CORRECTION", "INITIATOR_CORRECTION", "OFFER_PREPARATION"].includes(stage)) {
    body.push(<div key="corr" className="alert alert-warn"><AlertTriangle className="icon" aria-hidden="true" /><span><strong>Correction requested</strong> by {openCorrection.requested_by_name}: {openCorrection.reason}</span></div>);
  }
  if (lastRework?.rework_note && stage !== "INITIATOR_CORRECTION") {
    body.push(
      <div key="rework" className="alert alert-info">
        <span>
          <strong>RM rework note</strong>
          {lastRework.rework_note_at ? ` · ${formatLagos(lastRework.rework_note_at)}` : ""}: {lastRework.rework_note}
        </span>
      </div>,
    );
  }
  const prelimOut = b.prelim?.outputs as AffordabilityOutput | undefined;
  const finalOut = b.final?.outputs as AffordabilityOutput | undefined;
  // The approved terms now in force: the first credit approval's assessment, or an accepted lower amount since.
  const terms = (await approvedRetailAssessment(db, app.id)) ?? b.final ?? null;
  const termsOut = terms?.outputs as AffordabilityOutput | undefined;
  const revised = terms?.kind === "REVISION";
  const proposals = await amountProposals(db, app.id);
  // Bank process flow (Dec 2026): the Unit Head may approve before the CX reviewer; the CX reviewer can send it back.
  const ceiling = await amountCeiling(db, app);
  const uhFirst = stage === "UNIT_HEAD_REVIEW" && (await creditReviewPending(db, app.id));
  const uhBack = stage === "FIRST_CREDIT_REVIEW" ? await unitHeadApprovalBeforeCredit(db, app.id) : null;
  switch (stage) {
    case "BUSINESS_ENDORSEMENT":
    case "CX_CREDIT_REVIEW":
    case "MO_HEAD_REVIEW":
    case "OSS_REVIEW":
    case "TEAM_LEAD_REVIEW":
    case "HRS_REVIEW":
    case "HEAD_OF_UNIT_APPROVAL": {
      const pre = await preliminaryOk(db, app);
      const photos = rules ? checkPhotos(c.documents, rules, app.initiator_role === "DELIGHT_OFFICER" ? app.assigned_rm_id : app.initiator_id) : null;
      const tlBlocked = stage === "TEAM_LEAD_REVIEW" ? gapsBlocking(gapsNow, "TEAM_LEAD_REVIEW") : [];
      const priorDecisions = c.decisions.filter((d: { decision_kind: string | null; invalidated_at: Date | null; action: string }) => (d.decision_kind === "BUSINESS_REVIEW" || (stage === "CX_CREDIT_REVIEW" && d.decision_kind === "CREDIT")) && !d.invalidated_at);
      body.push(
        <ul key="cl" className="checklist">
          <Check ok={pre.ok}>Preliminary DSR {prelimOut?.dsr ? `${prelimOut.dsr.percent}% (≤ ${prelimOut.dsr.maxPercent}%)` : "—"}{pre.ok ? "" : `: ${pre.message}`}</Check>
          {stage === "OSS_REVIEW" && <Check ok={!!app.location_snapshot}>Originating outlet: {(app.location_snapshot as { outletName?: string } | null)?.outletName ?? "—"}</Check>}
          {photos && rules?.businessPhotos.minDistinct ? <Check ok={photos.distinctAngles >= photos.required}>{photos.distinctAngles} of {photos.required} distinct business photographs</Check> : null}
          {photos && rules?.businessPhotos.rmPhotoRequired ? <Check ok={photos.rmPhotoPresent}>Photograph categorised as RM with the business (reviewer confirms content)</Check> : null}
          {rules?.rmProposalRequired && <Check ok={!!b.proposal}>RM credit proposal{b.proposal ? ` v${b.proposal.version_no} by ${b.proposal.author_name}` : " missing"}</Check>}
        </ul>,
      );
      if (priorDecisions.length)
        body.push(
          <div key="prior" className="summary-box small">
            <p className="eyebrow">Prior recommendations</p>
            {priorDecisions.map((d: { id: string; stage: string; actor_name: string; action: string; reason: string | null }) => <p key={d.id} style={{ margin: "0 0 6px" }}><strong>{stageLabel(d.stage as Stage, app.approval_policy)}</strong> · {d.actor_name}: {d.reason}</p>)}
          </div>,
        );
      if (tlBlocked.length) body.push(<Blocked key="tlb">Blocked until configured: {tlBlocked.map((g) => g.label).join("; ")}.</Blocked>);
      let photoPending = false;
      if (stage === "TEAM_LEAD_REVIEW") {
        const review = await currentPhotoReview(db, app.id);
        if (review?.required) {
          photoPending = !review.decision;
          body.push(await KycReview({ c, b }));
          body.push(
            <section key="photo" className="summary-box" aria-labelledby="h-photo">
              <h3 id="h-photo" style={{ marginTop: 0 }}>Business Photograph Verification</h3>
              {review.decision === "UPLOADED" ? (
                <p className="small" style={{ margin: 0 }}><span className="badge badge-green">Photograph uploaded</span> by you on {formatLagos(review.decided_at)}. It is in Documents.</p>
              ) : review.decision === "SKIPPED" ? (
                <p className="small" style={{ margin: 0 }}><span className="badge badge-warn">Skipped</span> {formatLagos(review.decided_at)}. Reason: {review.skip_reason}. The Unit Head has been notified.</p>
              ) : (
                <>
                  <p className="small muted" style={{ marginTop: 0 }}>Upload an existing photograph of the business the Relationship Manager presented, or skip and give the reason. You do not need to take a new photograph. Either choice lets you complete your review.</p>
                  <PhotoVerification applicationId={app.id} minReason={MIN_SKIP_REASON} />
                </>
              )}
            </section>,
          );
        }
      }
      const actionMap: Record<string, [string, string, string]> = {
        BUSINESS_ENDORSEMENT: ["ENDORSE", "Approve and send to CX credit review", "Regional Business Executive review: customer, product eligibility, amount, documents, SeedFi assessment and any credit exception."],
        CX_CREDIT_REVIEW: ["RECOMMEND", "Recommend to the Credit Officer", "CX credit review: eligibility, credit assessment, facility details, supporting documents and any credit exception. The request then goes directly to the Credit Officer for the amount."],
        MO_HEAD_REVIEW: ["ENDORSE", "Endorse for credit", "Merchant Officer Head review of the request before credit."],
        OSS_REVIEW: ["RECOMMEND", "Recommend to Team Lead", "Completeness, outlet and state details, Altbox/Altshop location and evidence."],
        TEAM_LEAD_REVIEW: ["RECOMMEND", "Recommend to Head of Retail Sales", "Your independent view of the appraisal, proposal, financial evidence, DSR and commercial viability."],
        HRS_REVIEW: ["ENDORSE", b.cfg?.config.businessReview.headOfUnitStage === "DISTINCT" ? "Endorse to Head of Unit" : "Endorse for credit", "Prior recommendations, product compliance, commercial viability and the proposed terms."],
        HEAD_OF_UNIT_APPROVAL: ["APPROVE", "Grant business approval", "Final business approval before credit processing. This is not a credit approval."],
      };
      const [act, label, hint] = actionMap[stage];
      if (photoPending) body.push(<p key="photo-wait" className="small muted">Complete Business Photograph Verification above to recommend, return or decline.</p>);
      else if (!tlBlocked.length && pre.ok) body.push(<BusinessDecisionForm key="f" hidden={hidden} action={act} label={label} hint={hint} visitRequired={stage === "TEAM_LEAD_REVIEW" && !!rules?.visitRequired} rmPhotoRequired={stage === "TEAM_LEAD_REVIEW" && !!rules?.businessPhotos.rmPhotoRequired} doneHref={doneHref} verify={verifyFor(act, label)} />);
      if (!photoPending) secondary.push(["RETURN", "Return to initiator for correction", false], ["REJECT", "Decline", true]);
      break;
    }
    case "FIRST_CREDIT_REVIEW":
    case "CREDIT_CORRECTION": {
      const finalBlocked = gapsBlocking(gapsNow, "FINAL_ASSESSMENT");
      const current = b.final && b.final.version_id === app.current_version_id;
      const credit = rules?.documents.filter((d) => d.stage === "CREDIT" && d.requirement !== "OPTIONAL") ?? [];
      const dsrEx = b.exceptions.find((e: { type: string; status: string }) => e.type === "DSR" && e.status === "APPROVED");
      const benProblems = await beneficiaryRevalidation(db, app, now);
      const fiA = await currentAnalysis(db, app.id);
      const fiS = fiA ? { analysis: fiA, statements: [], intelligence: await savedIntelligence(db, fiA.id), recommendation: await savedRecommendation(db, fiA.id), bureau: [], isAnalyst: true, detail: true, freshness: await analysisFreshness(db, fiA) } : null;
      const verified = !current && fiS ? verifiedDefaults(fiS) : null;
      if (fiS?.recommendation)
        body.push(
          <p key="fi" className="small" style={{ margin: 0 }}>
            Automatic Statement Analysis v{fiA!.version}: <strong>{fiS.recommendation.outcomeLabel}</strong>
            {fiS.recommendation.dsr.percent ? ` · DSR ${fiS.recommendation.dsr.percent}%` : ""}
            {fiA!.source === "FIXTURE" ? " · test data" : ""} · <Link href={`/requests/${app.id}?tab=intelligence`}>open the analysis</Link>
          </p>,
        );
      body.push(
        <ul key="cl" className="checklist">
          <Check ok={!!current && b.final.result === "PASS"}>Final assessment for the current version{finalOut ? `: ${finalOut.result}${finalOut.dsr ? `, DSR ${finalOut.dsr.percent}%` : ""}` : ""}{dsrEx ? " (approved DSR exception on file)" : ""}</Check>
          {credit.map((d) => <Check key={d.code} ok={has(d.code)}>{CATEGORY_LABEL[d.code]}</Check>)}
          <Check ok={!benProblems.length}>Beneficiary unchanged and verified{benProblems.length ? `: ${benProblems.join(" ")}` : ""}</Check>
        </ul>,
      );
      if (finalBlocked.length) body.push(<Blocked key="fb">Final calculation is blocked until configured: {finalBlocked.map((g) => g.label).join("; ")}.</Blocked>);
      const finalInputs = b.final?.inputs as AffordabilityInput | undefined;
      const prelimInputs = b.prelim?.inputs as AffordabilityInput | undefined;
      const inputs = finalInputs ?? prelimInputs;
      // Fall back to the uploaded statements/payslips so the reviewer does not have to retype the period.
      const coverage = c.documents.filter((d) => !d.superseded_at && d.meta?.coverageFrom && d.meta?.coverageTo);
      const docFrom = coverage.map((d) => d.meta!.coverageFrom!).sort()[0] ?? "";
      const docTo = coverage.map((d) => d.meta!.coverageTo!).sort().at(-1) ?? "";
      const failing = ((b.final?.outputs as AffordabilityOutput | undefined)?.checks ?? []).filter((c) => !c.pass);
      const onlyDsrFail = failing.length > 0 && failing.every((c) => c.rule.startsWith("DSR within"));
      const approveReady = !!current && (b.final?.result === "PASS" || (b.final?.result === "FAIL" && onlyDsrFail && !!dsrEx));
      body.push(
        <details key="fa" open={!approveReady}>
          <summary className="small" style={{ fontWeight: 700, cursor: "pointer" }}>Final assessment ({rules?.dsr.denominator ? DSR_DENOMINATOR_LABELS[rules.dsr.denominator] : "denominator not configured"})</summary>
          <div style={{ marginTop: 8 }}>
            <FinalAssessmentForm
              applicationId={app.id}
              defaults={{
                incomeBasis: k2s(inputs?.incomeBasisKobo ?? b.data.incomeBasisKobo),
                annualInflow: k2s(inputs?.annualInflowKobo ?? b.data.annualInflowKobo),
                fromAnnual: !!rules?.dsr.denominator && ANNUAL_DENOMINATORS.includes(rules.dsr.denominator),
                recognitionPercent: rules?.dsr.inflowRecognitionPercent,
                principal: k2s(inputs?.principalKobo ?? ceiling),
                tenor: String(inputs?.tenorMonths ?? b.data.tenorMonths ?? ""),
                statementFrom: finalInputs?.statementFrom || prelimInputs?.statementFrom || docFrom,
                statementTo: finalInputs?.statementTo || prelimInputs?.statementTo || docTo,
                obligations: (inputs?.existingObligations ?? b.data.existingObligations).map((o) => ({ lender: o.lender, monthly: k2s(o.monthlyRepaymentKobo) })),
                denominatorLabel: rules?.dsr.denominator ? DSR_DENOMINATOR_LABELS[rules.dsr.denominator].toLowerCase() : "income basis",
                capApplies: !!rules?.principalTurnoverCap.applies,
                turnoverForCap: k2s(inputs?.turnoverForCapKobo),
              }}
              verified={verified}
            />
          </div>
        </details>,
      );
      body.push(<UploadPanel key="up" compact applicationId={app.id} title="Upload credit report or evidence" categories={["CREDIT_REPORT", "EXCEPTION_EVIDENCE", "SUPPORTING"].map((x) => ({ code: x, label: CATEGORY_LABEL[x] }))} />);
      if (stage === "FIRST_CREDIT_REVIEW") {
        if (current && !approveReady) body.push(<p key="fa-wait" className="small muted">Save a passing final assessment above before approving.</p>);
        if (task.assignee_role === "CX_CREDIT_REVIEWER") {
          // The CX reviewer's approval carries a comment for the Unit Head and Divisional Head.
          if (approveReady)
            body.push(
              <BusinessDecisionForm
                key="ap"
                hidden={hidden}
                action="APPROVE"
                label="Approve CX credit review"
                hint="Your CX review comment is shown to the Unit Head and Divisional Head with your approval."
                commentLabel="CX review comment"
                visitRequired={false}
                rmPhotoRequired={false}
                doneHref={doneHref}
                verify={verifyFor("APPROVE", "Approve CX credit review")}
              />,
            );
          else body.push(<TaskButton key="ap" hidden={hidden} action="APPROVE" label="Approve CX credit review" doneHref={doneHref} disabled />);
        } else body.push(<TaskButton key="ap" hidden={hidden} action="APPROVE" label="Approve credit appraisal" doneHref={doneHref} disabled={!approveReady} verify={verifyFor("APPROVE", app.approval_policy === "RETAIL_CX_V1" ? "Approve CX credit review" : "Approve credit appraisal")} />);
        if (uhBack) secondary.push(["RETURN_TO_UH", `Return to the Unit Head (${uhBack.actor_name})`, false]);
        secondary.push(["RETURN", "Return to initiator for correction", false], ["REJECT", "Decline", true]);
      } else {
        body.push(<TaskButton key="rs" hidden={hidden} action="RESUBMIT" label={`Resubmit to ${stageLabel((openCorrection?.from_stage as Stage) ?? "SECOND_CREDIT_REVIEW", app.approval_policy)}`} doneHref={doneHref} />);
        secondary.push(["REQUEST_INITIATOR", "Request changes from the initiator", false]);
      }
      break;
    }
    case "SECOND_CREDIT_REVIEW":
    case "UNIT_HEAD_REVIEW":
    case "DIVISIONAL_HEAD_REVIEW": {
      {
        // What came back from the RM on a lower amount proposed at this stage.
        const back = proposals.find((p) => p.stage === stage && p.status !== "PENDING" && p.decided_at && new Date(p.decided_at) >= new Date(task.entered_at));
        if (back)
          body.push(
            <div key="amt-back" className={`alert ${back.status === "ACCEPTED" ? "alert-success" : "alert-warn"}`} role="status">
              <span>
                <strong>{back.status === "ACCEPTED" ? "The RM accepted the lower amount" : "The RM declined the lower amount"}</strong>: {formatKobo(back.to_kobo)} instead of {formatKobo(back.from_kobo)}
                {back.decision_note ? `. Note: “${back.decision_note.replace(/[.!?]+$/, "")}”` : ""}. Approved terms now {formatKobo(back.status === "ACCEPTED" ? back.to_kobo : back.from_kobo)}.
              </span>
            </div>,
          );
      }
      if (uhFirst) {
        body.push(
          <div key="uhf" className="summary-box small">
            <p className="eyebrow">Before the CX review</p>
            You decide before the CX reviewer records the credit assessment. Amount for review <strong>{formatKobo(ceiling)}</strong>
            {ceiling < Number(app.requested_amount_kobo ?? 0) ? ` (requested ${formatKobo(app.requested_amount_kobo)}; your lower amount was accepted by the RM)` : ""}.
            {prelimOut ? <> The RM&apos;s preliminary assessment: {prelimOut.result === "PASS" ? "passes" : prelimOut.result.toLowerCase()}, monthly {prelimOut.proposedMonthlyDisplay}.</> : null}
            <br />You can suggest a lower amount, never a higher one. Return sends the request to the RM.
          </div>,
        );
        body.push(<ProposeAmountForm key="propose" hidden={hidden} doneHref={doneHref} currentKobo={ceiling} beforeCredit />);
      } else {
        if (termsOut) body.push(<AssessmentSummary key="a" out={termsOut} title={revised ? "Approved terms (lower amount accepted by the RM)" : "Approved assessment snapshot"} meta={`Configuration v${terms.rules.configVersion}${b.final?.assessor_name && !revised ? ` · ${b.final.assessor_name}` : ""}`} />);
        else body.push(<Blocked key="a">No final assessment on record.</Blocked>);
        if (termsOut) body.push(<ProposeAmountForm key="propose" hidden={hidden} doneHref={doneHref} currentKobo={Number((terms.inputs as AffordabilityInput).principalKobo)} />);
      }
      {
        // The saved financial intelligence report and the analyst's confirmation, for every approver.
        const fa = await currentAnalysis(db, app.id);
        const rec = fa ? await savedRecommendation(db, fa.id) : null;
        const rv = (await reviewsFor(db, app.id))[0];
        if (fa || rv)
          body.push(
            <p key="fi" className="small" style={{ margin: 0 }}>
              {rv?.kind === "MANUAL" ? (
                <strong>Manual Financial Assessment (approved exception)</strong>
              ) : (
                <>
                  Automatic Statement Analysis v{fa!.version}: <strong>{rec?.outcomeLabel ?? fa!.status.toLowerCase()}</strong>
                  {rec?.dsr.percent ? ` · DSR ${rec.dsr.percent}% (limit ${rec.dsr.thresholdPercent}%)` : ""}
                  {fa!.source === "FIXTURE" ? " · test data" : ""}
                </>
              )}
              {rv && rv.kind !== "MANUAL" ? ` · ${rv.kind === "ADJUSTED" ? "adjusted" : "confirmed"} by ${rv.actor_name}` : ""} · <Link href={`/requests/${app.id}?tab=intelligence`}>open the report</Link>
            </p>,
          );
      }
      const route = app.route;
      if (stage === "SECOND_CREDIT_REVIEW" && route !== 1) body.push(<TaskButton key="p" hidden={hidden} action="PROCEED" label="Proceed (independent credit review)" doneHref={doneHref} verify={verifyFor("PROCEED", "Proceed (concur)")} />);
      else {
        const uh = stage === "UNIT_HEAD_REVIEW";
        const label = uhFirst ? "Approve and send to CX review" : uh ? "Approve for Disbursement" : "Approve (credit)";
        body.push(<TaskButton key="p" hidden={hidden} action="APPROVE" label={label} doneHref={doneHref} disabled={openIntelJustify.length > 0} verify={verifyFor("APPROVE", stage === "DIVISIONAL_HEAD_REVIEW" ? "Final approval" : label === "Approve (credit)" ? "Concur and approve" : label)} />);
      }
      if (uhFirst) secondary.push(["RETURN", "Return to the RM", false]);
      else if (stage !== "SECOND_CREDIT_REVIEW" || route === 1) secondary.push(["RETURN", "Return to the first credit reviewer", false]);
      secondary.push(["REJECT", "Decline", true]);
      break;
    }
    case "INITIATOR_CORRECTION":
      body.push(<p key="t" className="small" style={{ margin: 0 }}>Correct the application and resubmit. It goes straight back to the person who returned it; any change to the amount, tenor, structure, vendor or beneficiary is shown to them.</p>);
      body.push(<Link key="l" className="btn btn-primary" href={`/requests/${app.id}/edit`}>Edit and resubmit</Link>);
      break;
    case "OFFER_PREPARATION": {
      const tpl = app.product_code ? await retailTemplate(db as never, app.product_code, app.financing_structure) : null;
      const offerBlocked = [...gapsBlocking(gapsNow, "OFFER"), ...gapsBlocking(gapsNow, "FINAL_ASSESSMENT")];
      const contracting = gapsBlocking(gapsNow, "CONTRACTING");
      const seq = structureRules(effective ? profileRules(effective.config, app.customer_profile) : null, app.financing_structure)?.contractSequence ?? [];
      const checklist = await checklistStatus(db, app);
      const missing = checklist.filter((i) => i.required && !i.onFile).map((i) => i.code);
      const accountNumber = app.customer_account_number ?? (app.repayment_account as { accountNumber?: string } | null)?.accountNumber ?? "";
      const accountReady = !!accountNumber && !!app.disbursement_ledger_account;
      if (termsOut) body.push(<div key="terms" className="summary-box small"><p className="eyebrow">Approved terms{revised ? " (revised amount)" : ""}</p>{termsOut.structureLabel} · {termsOut.rateLabel}<br />Principal {formatKobo((terms.inputs as AffordabilityInput).principalKobo)} · total payable {formatKobo(termsOut.totalPayableKobo)} · monthly {termsOut.proposedMonthlyDisplay}<br /><strong>{termsOut.insurance}</strong></div>);
      if (offerBlocked.length) body.push(<Blocked key="ob">Offer generation blocked until configured: {offerBlocked.map((g) => g.label).join("; ")}.</Blocked>);
      else if (!tpl) body.push(<Blocked key="nt">No active offer template for this product and structure.</Blocked>);
      else if (!tpl.production_approved) body.push(<Blocked key="na">The offer template “{tpl.name}” v{tpl.version} has not been approved by the bank. Offers are generated only from approved templates (Administration → Offer templates).</Blocked>);
      else body.push(<GenerateOffer key="g" applicationId={app.id} hasOffer={has("GENERATED_OFFER")} templateLabel={`${tpl.name} v${tpl.version}`} />);
      if (contracting.length) body.push(<Blocked key="cs">Contractual sequence not configured: {contracting.map((g) => g.label).join("; ")}.</Blocked>);
      else if (seq.length) body.push(<div key="seq" className="small"><strong>Contract sequence ({STRUCTURE_LABELS[app.financing_structure as StructureCode]}):</strong><ol>{seq.map((s) => <li key={s}>{s}</li>)}</ol></div>);
      const ins = await insuranceInstruction(db, app.id);
      if (ins) body.unshift(<InsuranceCard key="ins" ins={ins} canConfirm />);
      body.push(<OfferPackDetailsForm key="opd" applicationId={app.id} customerAccountNumber={accountNumber} disbursementLedgerAccount={app.disbursement_ledger_account ?? ""} />);
      const docsList = checklist.filter((i) => !i.confirmation);
      body.push(
        <DocTiles
          key="tiles"
          applicationId={app.id}
          title="Documents for the offer pack"
          intro="Upload each one on its own card. Signed copies the customer returns online appear here automatically."
          items={[
            ...docsList.map((i) => ({ code: i.code, label: i.label, required: i.required, onFile: i.onFile, readOnly: i.code === "GENERATED_OFFER" })),
          ]}
        />,
      );
      body.push(
        <section key="other" className="card">
          <OtherDocuments applicationId={app.id} />
        </section>,
      );
      body.push(
        <section key="cf" className="doc-tiles-wrap">
          <ClosingConfirmations applicationId={app.id} items={confirmationItems(checklist)} canEdit />
        </section>,
      );
      if (missing.length) body.push(<Blocked key="miss">Missing: {missing.map((m) => CHECKLIST_LABELS[m] ?? CATEGORY_LABEL[m]).join(", ")}.</Blocked>);
      if (!accountReady) body.push(<Blocked key="acct">Save the customer&apos;s account number and the disbursement ledger account before submitting.</Blocked>);
      body.push(<SubmitPack key="sp" hidden={hidden} doneHref={doneHref} disabled={missing.length > 0 || contracting.length > 0 || !accountReady} sequence={seq} />);
      break;
    }
    case "DISBURSEMENT_CHECK": {
      const benProblems = await beneficiaryRevalidation(db, app, now);
      body.push(<ul key="cl" className="checklist"><Check ok={has("CRMS_EVIDENCE")}>CRMS evidence uploaded</Check><Check ok={!benProblems.length}>Beneficiary still verified and unchanged{benProblems.length ? `: ${benProblems.join(" ")}` : ""}</Check></ul>);
      body.push(<p key="n" className="small muted" style={{ margin: 0 }}>“Logged CRMS” is an officer attestation backed by the uploaded evidence (no CRMS integration is connected).</p>);
      body.push(<UploadPanel key="u" compact applicationId={app.id} title="Upload CRMS evidence" categories={[{ code: "CRMS_EVIDENCE", label: CATEGORY_LABEL.CRMS_EVIDENCE }, { code: "SUPPORTING", label: CATEGORY_LABEL.SUPPORTING }]} />);
      if (benProblems.length) body.push(<Blocked key="b">Return the request to the initiator to update the beneficiary; this triggers re-approval.</Blocked>);
      else if (app.disbursement_flow === "TWO_LEVEL") {
        const tl = await twoLevelView(db, app.id);
        const back = tl.legs.filter((l) => l.level === 1 && l.status === "RETURNED").at(-1);
        if (back) body.push(<div key="l1back" className="alert alert-warn"><span><strong>Returned by {back.returned_by_name}</strong>: {back.returned_reason}</span></div>);
        body.push(
          <DisbursementStepForm
            key="l1"
            hidden={{ ...hidden, crmsLogged: "true" }}
            action="OKAY"
            submitLabel="Initiate initial disbursement"
            doneHref={doneHref}
            intro={`Level 1 of 2. Initiate the disbursement of ${terms ? formatKobo((terms.inputs as AffordabilityInput).principalKobo) : "the approved amount"} in Core Banking, then record it here. Disbursement Officer 2 approves it; nothing is recorded as disbursed until then.`}
            checklist={["I logged the CRMS code (evidence uploaded above)", "The amount, customer account and ledger account match the approved terms and the executed offer"]}
            fields={[
              { name: "dealNumber", label: "Core Banking deal number", required: true },
              { name: "ledgerAccount", label: "Disbursement ledger account", required: true },
              { name: "initiationRef", label: "Initiation reference (if any)" },
              { name: "remarks", label: "Remarks for Disbursement Officer 2", type: "textarea" },
            ]}
          />,
        );
      } else body.push(<CrmsOkay key="o" hidden={hidden} doneHref={doneHref} />);
      secondary.push(["SEND_FOR_CORRECTION", "Send for correction (credit reviewer)", false], ["RETURN", "Return to initiator (beneficiary revalidation)", false], ["REJECT", "Decline", true]);
      break;
    }
    case "PRE_DISBURSEMENT_REVIEW": {
      const steps = await preSteps(db, app as never);
      body.push(<ul key="pre" className="checklist">{steps.map((st) => <Check key={st.key} ok={st.done}>{st.label}: {st.note}</Check>)}</ul>);
      body.push(<UploadPanel key="cu" compact applicationId={app.id} title="Upload the insurance and CRMS evidence" categories={["INSURANCE_EVIDENCE", "CRMS_EVIDENCE", "SUPPORTING"].map((x) => ({ code: x, label: CATEGORY_LABEL[x] }))} />);
      body.push(<p key="desk" className="small" style={{ margin: 0 }}>Record the invoice confirmation and CRMS, then send to Disbursement Officer 1, from <Link href={`/desk?open=${app.id}`}>your desk</Link>.</p>);
      secondary.push(["RETURN", "Return to the RM for correction", false]);
      break;
    }
    case "INITIAL_DISBURSEMENT_APPROVAL":
    case "POST_DISBURSEMENT_DOCS":
    case "PDO_REVIEW":
    case "FINAL_BOOKING_INITIATION":
    case "FINAL_BOOKING_APPROVAL": {
      const tl = await twoLevelView(db, app.id);
      const l1 = tl.legs.filter((l) => l.level === 1 && l.status !== "RETURNED").at(-1);
      const l2 = tl.legs.filter((l) => l.level === 2 && l.status !== "RETURNED").at(-1);
      const lastSub = tl.submissions.at(-1);
      const returnsOf = (lvl: 1 | 2) => tl.legs.filter((l) => l.level === lvl && l.status === "RETURNED");
      if (l1)
        body.push(
          <div key="l1" className="summary-box small">
            <p className="eyebrow">Level 1 · initial disbursement {l1.status === "APPROVED" ? "completed" : "initiated, awaiting approval"}</p>
            {formatKobo(l1.amount_kobo)} · deal <span className="mono">{l1.deal_number}</span> · ledger <span className="mono">{l1.ledger_account}</span>
            {l1.initiation_ref ? <> · initiation <span className="mono">{l1.initiation_ref}</span></> : null}
            <br />Initiated by {l1.initiated_by_name}, {formatLagos(l1.initiated_at)}{l1.initiator_remarks ? `: “${l1.initiator_remarks}”` : ""}
            {l1.status === "APPROVED" && <><br />Approved by {l1.approved_by_name}, {formatLagos(l1.approved_at!)} · transaction <span className="mono">{l1.transaction_ref}</span> · value date {l1.value_date}</>}
          </div>,
        );
      for (const r of [...returnsOf(1), ...returnsOf(2)].filter((r) => (stage === "FINAL_BOOKING_INITIATION" ? r.level === 2 : stage === "INITIAL_DISBURSEMENT_APPROVAL" ? false : false)))
        body.push(<div key={`ret-${r.id}`} className="alert alert-warn"><span><strong>Returned by {r.returned_by_name}</strong>: {r.returned_reason}</span></div>);
      if (stage === "INITIAL_DISBURSEMENT_APPROVAL") {
        const mine = l1?.initiated_by === task.assignee_id;
        body.push(<UploadPanel key="u" compact applicationId={app.id} title="Upload the Core Banking confirmation" categories={[{ code: "INITIAL_DISBURSEMENT_EVIDENCE", label: CATEGORY_LABEL.INITIAL_DISBURSEMENT_EVIDENCE }, { code: "SUPPORTING", label: CATEGORY_LABEL.SUPPORTING }]} />);
        body.push(
          <DisbursementStepForm
            key="a1"
            hidden={hidden}
            action="APPROVE_DISBURSEMENT"
            submitLabel="Approve initial disbursement"
            doneHref={doneHref}
            disabled={mine || !has("INITIAL_DISBURSEMENT_EVIDENCE")}
            disabledReason={mine ? "You initiated this disbursement; a different Disbursement Officer 2 must approve it." : "Upload the Core Banking confirmation first."}
            intro="Approve the transaction in Core Banking yourself, then record its confirmation. ARAF records the disbursement only now."
            checklist={["I independently verified the amount, customer account, ledger account and deal number", "The transaction is approved in Core Banking"]}
            fields={[
              { name: "transactionRef", label: "Core Banking transaction reference", required: true },
              { name: "valueDate", label: "Value date", type: "date", required: true, defaultValue: lagosDate(now) },
              { name: "remarks", label: "Remarks", type: "textarea" },
            ]}
          />,
        );
        secondary.push(["RETURN", "Return to Disbursement Officer 1 for rework", false]);
      }
      if (stage === "POST_DISBURSEMENT_DOCS") {
        const back = lastSub?.outcome === "RETURNED" ? lastSub : null;
        if (back) body.push(<div key="pback" className="alert alert-warn"><span><strong>Returned by {back.reviewed_by_name}</strong> ({formatLagos(back.reviewed_at!)}): {back.review_reason}</span></div>);
        body.push(<ul key="pcl" className="checklist"><Check ok={has("ASSET_DELIVERY_FORM")}>Asset delivery form</Check><Check ok={has("TRANSACTION_RECEIPT")}>Transaction receipt</Check></ul>);
        body.push(<UploadPanel key="pu" compact applicationId={app.id} title="Upload the post-disbursement documents" categories={["ASSET_DELIVERY_FORM", "TRANSACTION_RECEIPT", "SUPPORTING"].map((x) => ({ code: x, label: CATEGORY_LABEL[x] }))} />);
        body.push(
          <DisbursementStepForm
            key="ps"
            hidden={hidden}
            action="SUBMIT_POST_DISBURSEMENT"
            submitLabel="Submit post-disbursement documents"
            doneHref={doneHref}
            disabled={!has("ASSET_DELIVERY_FORM") || !has("TRANSACTION_RECEIPT")}
            disabledReason="Upload both documents before submitting."
            fields={[{ name: "reason", label: back ? "Response to rework / comments" : "Remarks (optional)", type: "textarea", required: !!back, minLength: back ? 10 : undefined }]}
          />,
        );
      }
      if (stage === "PDO_REVIEW") {
        // The RM provides the documents; the Pre-disbursement Officer uploads and verifies them.
        const due = app.post_docs_due_at ? new Date(app.post_docs_due_at) : null;
        if (due) body.push(<p key="due" className="small muted" style={{ margin: 0 }}>RM documents {due.getTime() < now.getTime() ? "were due" : "due"} {formatLagos(due)}.</p>);
        body.push(<ul key="pcl" className="checklist"><Check ok={has("ASSET_DELIVERY_FORM")}>Asset delivery form</Check><Check ok={has("TRANSACTION_RECEIPT")}>Transaction receipt</Check></ul>);
        body.push(<UploadPanel key="pu" compact applicationId={app.id} title="Upload the documents the RM provided" categories={["ASSET_DELIVERY_FORM", "TRANSACTION_RECEIPT", "SUPPORTING"].map((x) => ({ code: x, label: CATEGORY_LABEL[x] }))} />);
        body.push(
          <DisbursementStepForm
            key="pv"
            hidden={hidden}
            action="VERIFY_DOCUMENTS"
            submitLabel="Verified: send for final booking"
            doneHref={doneHref}
            disabled={!has("ASSET_DELIVERY_FORM") || !has("TRANSACTION_RECEIPT")}
            disabledReason="Upload the asset delivery form and the transaction receipt first. Use Email RM on your desk to chase them."
            checklist={["The asset delivery form is signed by the customer and matches the asset financed", "The transaction receipt matches the initial disbursement (amount, beneficiary, date)", "Nothing is missing for the final booking"]}
            fields={[{ name: "reason", label: "Verification remarks (optional)", type: "textarea" }]}
          />,
        );
        body.push(<p key="desk" className="small" style={{ margin: 0 }}><Link href={`/desk?open=${app.id}`}>Open on my desk</Link></p>);
      }
      if (stage === "FINAL_BOOKING_INITIATION") {
        const principal = terms ? k2s((terms.inputs as AffordabilityInput).principalKobo) : "";
        body.push(<BookFacilityForm key="fb" hidden={hidden} principal={principal} defaultDue={addDaysToDateString(lagosDate(now), 30)} doneHref={doneHref} finalBooking />);
        secondary.push(["RETURN", "Return to the Pre-disbursement Officer", false]);
      }
      if (stage === "FINAL_BOOKING_APPROVAL" && l2) {
        const bk = l2.booking as Record<string, string | number>;
        const mine = l2.initiated_by === task.assignee_id;
        body.push(
          <div key="l2" className="summary-box small">
            <p className="eyebrow">Level 2 · final booking initiated by {l2.initiated_by_name}, {formatLagos(l2.initiated_at)}</p>
            Facility <span className="mono">{String(bk.bookingRef)}</span> · {formatKobo(Number(bk.principalKobo))} · first repayment {String(bk.firstDueDate)} · {String(bk.repaymentMethod).toLowerCase()}
            <br />{String(bk.branchName)} ({String(bk.branchCode)}) · DAO {String(bk.daoCode)} · ledger {String(bk.disbursementLedgerAccount)} ({String(bk.ledgerAccountNumber)})
            {l2.initiator_remarks ? <><br />“{l2.initiator_remarks}”</> : null}
          </div>,
        );
        body.push(<UploadPanel key="u2" compact applicationId={app.id} title="Upload the Core Banking booking confirmation" categories={[{ code: "FINAL_BOOKING_EVIDENCE", label: CATEGORY_LABEL.FINAL_BOOKING_EVIDENCE }, { code: "SUPPORTING", label: CATEGORY_LABEL.SUPPORTING }]} />);
        body.push(
          <DisbursementStepForm
            key="a2"
            hidden={hidden}
            action="APPROVE_BOOKING"
            submitLabel="Approve final booking"
            doneHref={doneHref}
            disabled={mine || !has("FINAL_BOOKING_EVIDENCE")}
            disabledReason={mine ? "You initiated this booking; a different Disbursement Officer 2 must approve it." : "Upload the Core Banking booking confirmation first."}
            checklist={["I independently verified the booking against the approved terms, the initial disbursement and the PDO's verification", "The booking is approved in Core Banking"]}
            fields={[{ name: "reason", label: "Remarks", type: "textarea" }]}
          />,
        );
        secondary.push(["RETURN", "Return to Disbursement Officer 1 for rework", false]);
      }
      break;
    }
    case "DISBURSEMENT_BOOKING": {
      const principal = terms ? k2s((terms.inputs as AffordabilityInput).principalKobo) : "";
      body.push(<BookFacilityForm key="bk" hidden={hidden} principal={principal} defaultDue={addDaysToDateString(lagosDate(now), 30)} defaultLedger={app.disbursement_ledger_account ?? ""} doneHref={doneHref} />);
      secondary.push(["REJECT", "Decline", true]);
      break;
    }
    case "PAYMENT_RECONCILIATION": {
      const fac = b.facility!;
      const pay = await paymentPosition(db, fac.id, Number(fac.principal_kobo));
      const events = (await db.query("SELECT e.*, s.full_name AS recorded_by_name FROM payment_events e LEFT JOIN staff s ON s.id = e.recorded_by WHERE facility_id = $1 ORDER BY recorded_at", [fac.id])).rows;
      const evidence = docs.filter((d) => d.category === "PAYMENT_EVIDENCE").map((d) => ({ id: d.id, label: `${d.filename} (v${d.version_no})` }));
      body.push(<p key="t" className="small" style={{ margin: 0 }}>Facility {fac.booking_ref}: {formatKobo(fac.principal_kobo)} to {b.ben?.vendorName} ({b.ben?.institutionName} · {b.ben?.accountNumber}). Record each payment outcome with evidence; a payment is successful only when confirmed amounts (net of reversals) equal the principal.</p>);
      if (c.bookingDetails) body.push(
        <div key="bd" className="summary-box small">
          <strong>Booking details:</strong> {c.bookingDetails.branch_name} ({c.bookingDetails.branch_code}) · RM {c.bookingDetails.rm_name} / DAO {c.bookingDetails.dao_code} · ledger {c.bookingDetails.disbursement_ledger_account} ({c.bookingDetails.ledger_account_number}) · {c.bookingDetails.repayment_method.toLowerCase()} repayments
        </div>,
      );
      body.push(
        <div key="pos" className="state-row">
          <span>Status <span className={`badge ${pay.status === "CONFIRMED" ? "badge-green" : pay.status === "PENDING" ? "badge-warn" : ""}`}>{pay.status.toLowerCase()}</span></span>
          <span className="tnum">Confirmed net {formatKobo(pay.netKobo)}</span>
        </div>,
      );
      if (events.length)
        body.push(
          <table key="ev" className="data small">
            <thead><tr><th>Ref</th><th>Event</th><th className="right">Amount</th><th>Recorded</th></tr></thead>
            <tbody>{events.map((e: { id: string; payment_ref: string; event_type: string; amount_kobo: string; recorded_by_name: string | null; recorded_at: Date; source: string }) => <tr key={e.id}><td className="mono">{e.payment_ref}</td><td>{e.event_type.toLowerCase()} ({e.source === "INTEGRATION" ? "integration" : "manual with evidence"})</td><td className="num">{formatKobo(e.amount_kobo)}</td><td>{e.recorded_by_name ?? "system"} · {formatLagos(e.recorded_at)}</td></tr>)}</tbody>
          </table>,
        );
      body.push(<UploadPanel key="u" compact applicationId={app.id} title="Upload payment evidence" categories={[{ code: "PAYMENT_EVIDENCE", label: CATEGORY_LABEL.PAYMENT_EVIDENCE }]} />);
      body.push(<details key="pe" open><summary className="small" style={{ fontWeight: 700, cursor: "pointer" }}>Record payment outcome</summary><div style={{ marginTop: 8 }}><PaymentEventForm applicationId={app.id} evidence={evidence} principal={k2s(fac.principal_kobo)} /></div></details>);
      body.push(<TaskButton key="rc" hidden={hidden} action="RECONCILE_PAYMENT" label="Confirm payment reconciled" disabled={pay.status !== "CONFIRMED"} confirm="Confirm that the payment is reconciled against the evidence? The facility becomes active and post-disbursement tasks are created." doneHref={doneHref} />);
      break;
    }
    case "FULFILMENT": {
      const evidence = docs.filter((d) => d.category === "FULFILMENT_EVIDENCE").map((d) => ({ id: d.id, label: `${d.filename} (v${d.version_no})` }));
      body.push(<p key="pd" className="small muted" style={{ margin: 0 }}>Upload the post-disbursement documents: the asset confirmation / delivery form and the transaction receipt.</p>);
      body.push(<UploadPanel key="u" compact applicationId={app.id} title="Upload post-disbursement documents" categories={[{ code: "FULFILMENT_EVIDENCE", label: CATEGORY_LABEL.FULFILMENT_EVIDENCE }, { code: "SUPPORTING", label: CATEGORY_LABEL.SUPPORTING }]} />);
      if (!evidence.length) body.push(<Blocked key="ev-missing">Please upload evidence of delivery or acquisition before confirming disbursement.</Blocked>);
      for (const f of b.fulfilment) {
        if (f.status === "DONE") body.push(<p key={f.kind} className="small" style={{ margin: 0 }}>✓ {FULFILMENT_LABELS[f.kind as FulfilmentKind]}: {f.note}</p>);
        else body.push(<FulfilmentForm key={f.kind} applicationId={app.id} kind={f.kind} label={FULFILMENT_LABELS[f.kind as FulfilmentKind]} evidence={evidence} />);
      }
      const open = b.fulfilment.filter((f: { status: string }) => f.status !== "DONE").length;
      body.push(<TaskButton key="cf" hidden={hidden} action="COMPLETE_FULFILMENT" label="Submit post-disbursement documents" disabled={open > 0 || !evidence.length} doneHref={doneHref} />);
      body.push(<p key="n" className="small muted" style={{ margin: 0 }}>Completing the application does not close the facility; it stays active until fully settled.</p>);
      break;
    }
    case "AMOUNT_CONFIRMATION": {
      const p = proposals.find((x) => x.status === "PENDING");
      if (!p) {
        body.push(<Blocked key="np">There is no proposed amount waiting on this request.</Blocked>);
        break;
      }
      const monthly = monthlyKobo(p.outputs);
      body.push(
        <div key="prop" className="amount-proposal">
          <p className="eyebrow">Proposed by {p.proposed_by_name} · {ROLE_LABELS[p.proposed_role as Role] ?? p.proposed_role}</p>
          <div className="amount-change">
            <span className="was" data-private="">{formatKobo(p.from_kobo)}</span>
            <span className="arrow" aria-hidden="true">→</span>
            <span className="now" data-private="">{formatKobo(p.to_kobo)}</span>
          </div>
          <p className="small" style={{ margin: "8px 0" }}>
            <strong>Reason:</strong> “{p.reason}”
          </p>
          <dl className="amount-terms small">
            <div><dt>New monthly repayment</dt><dd data-private="">{monthly !== null ? formatKobo(monthly) : "—"}</dd></div>
            <div><dt>Total payable</dt><dd data-private="">{p.outputs?.totalPayableKobo != null ? formatKobo(p.outputs.totalPayableKobo) : "—"}</dd></div>
            <div><dt>DSR at the new amount</dt><dd>{p.outputs?.dsr ? `${p.outputs.dsr.percent}% (limit ${p.outputs.dsr.maxPercent}%)` : "—"}</dd></div>
          </dl>
        </div>,
      );
      body.push(<p key="how" className="small muted" style={{ margin: 0 }}>Confirm with the customer. If they accept, the offer and repayment schedule use the new amount. Either way the request goes back to {p.proposed_by_name}. To stop the request instead, use Withdraw request.</p>);
      body.push(<AmountDecisionForm key="dec" hidden={hidden} doneHref={doneHref} toLabel={formatKobo(p.to_kobo)} />);
      break;
    }
    default:
      return null;
  }
  return (
    <div className="card action-panel">
      <p className="eyebrow">Your action</p>
      <h2>
        <span className="role-tag">{ROLE_LABELS[task.assignee_role as Role]}</span>
        {STAGE_LABELS[stage]}
      </h2>
      <p className="small muted" style={{ marginTop: -4 }}>Assigned {formatLagos(task.assigned_at)}</p>
      <div className="stack">{body}</div>
      {secondary.length > 0 && (
        <>
          <hr />
          <div className="stack">
            {secondary.map(([a, label, danger]) => (
              <ReasonButton key={a} hidden={hidden} action={a} label={label} danger={danger} doneHref={doneHref} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function SubmitPack({ hidden, doneHref, disabled, sequence }: { hidden: Record<string, string>; doneHref: string; disabled: boolean; sequence: string[] }) {
  return sequence.length ? <ContractSubmit hidden={hidden} doneHref={doneHref} disabled={disabled} /> : <TaskButton hidden={hidden} action="SUBMIT_PACK" label="Submit pack to Disbursement Officer 1" disabled={disabled} doneHref={doneHref} />;
}

/** Side tools: withdraw (initiator), suspend/resume (Super Admin / HRS), exception decisions, facility servicing. */
export async function RetailCaseTools({ c, staffId, roles }: { c: Case; staffId: string; roles: string[] }) {
  const app = c.app;
  const out: React.ReactNode[] = [];
  const closed = ["COMPLETED", "CLOSED", "REJECTED", "WITHDRAWN", "EXPIRED"].includes(app.stage);
  const fac = (await db.query<FacilityRow>("SELECT * FROM facilities WHERE application_id = $1", [app.id])).rows[0] ?? null;
  const checks = (await db.query<CreditCheckRow>("SELECT DISTINCT ON (person_key) * FROM credit_checks WHERE application_id = $1 ORDER BY person_key, created_at DESC", [app.id])).rows;
  if (checks.length && app.stage !== "DRAFT") out.push(<CreditSummary key="credit" checks={checks} />);
  // Request controls (withdraw, suspend/resume) are grouped in one card rather than floating between panels.
  const controls: React.ReactNode[] = [];
  if (app.initiator_id === staffId && !closed && !fac) controls.push(<ReasonForm key="w" kind="withdraw" hidden={{ applicationId: app.id }} label="Withdraw request" danger />);
  if ((roles.includes("SUPER_ADMIN") || roles.includes("HEAD_OF_RETAIL_SALES")) && !closed) controls.push(<ReasonForm key="s" kind={app.suspended_at ? "resume" : "suspend"} hidden={{ applicationId: app.id }} label={app.suspended_at ? "Resume request" : "Suspend request"} />);
  if (roles.includes("SUPER_ADMIN") && app.stage === "COMPLETED")
    controls.push(<ReasonForm key="c" kind="conclude" hidden={{ applicationId: app.id }} label="Confirm transaction conclusion" help="Marks this completed transaction as booked and closed. The facility stays open for repayments until it is settled." />);
  if (controls.length)
    out.push(
      <div key="controls" className="card">
        <p className="eyebrow">Request controls</p>
        <div className="stack">{controls}</div>
      </div>,
    );
  const pending = (await db.query("SELECT * FROM policy_exceptions WHERE application_id = $1 AND status = 'REQUESTED'", [app.id])).rows.filter((e: { approver_role: string; requested_by: string }) => roles.includes(e.approver_role) && e.requested_by !== staffId && app.initiator_id !== staffId);
  for (const e of pending) out.push(<div key={e.id} className="summary-box small"><strong>{e.type === "MANUAL_ASSESSMENT" ? "Manual Financial Assessment" : e.type} exception requested:</strong> {e.reason}<ExceptionDecision exceptionId={e.id} /></div>);
  if (fac && roles.includes("COLLECTIONS_OFFICER") && ["ACTIVE", "IN_ARREARS", "RESTRUCTURED", "SETTLED"].includes(fac.status)) {
    const pos = await facilityPosition(db, fac.id, lagosDate(new Date()));
    const evidence = c.documents.filter((d) => d.category === "REPAYMENT_EVIDENCE" && !d.superseded_at && d.scan_status === "CLEAN").map((d) => ({ id: d.id, label: d.filename }));
    const restr = (await db.query("SELECT * FROM servicing_actions WHERE facility_id = $1 AND kind = 'RESTRUCTURE_REQUEST' AND status = 'REQUESTED'", [fac.id])).rows;
    out.push(
      <div key="svc" className="card">
        <p className="eyebrow">Servicing</p>
        <h2>Repayments and recovery</h2>
        <p className="small muted">Outstanding {formatKobo(pos.outstandingKobo)}; overdue {formatKobo(pos.overdueKobo)}. No repayment feed is integrated: record repayments with evidence.</p>
        <UploadPanel compact applicationId={app.id} title="Upload repayment evidence" categories={[{ code: "REPAYMENT_EVIDENCE", label: CATEGORY_LABEL.REPAYMENT_EVIDENCE }]} />
        <ServicingForms facilityId={fac.id} evidence={evidence} canClose={pos.outstandingKobo === 0 && fac.status !== "CLOSED"} restructurePending={restr.map((r: { id: string; note: string; approver_role: string; recorded_by: string }) => ({ id: r.id, note: r.note, canDecide: roles.includes(r.approver_role) && r.recorded_by !== staffId }))} />
      </div>,
    );
  } else if (fac) {
    const restr = (await db.query("SELECT * FROM servicing_actions WHERE facility_id = $1 AND kind = 'RESTRUCTURE_REQUEST' AND status = 'REQUESTED'", [fac.id])).rows.filter((r: { approver_role: string; recorded_by: string }) => roles.includes(r.approver_role) && r.recorded_by !== staffId);
    if (restr.length) out.push(<div key="rs" className="card"><h2>Restructuring decision</h2><ServicingForms decisionOnly facilityId={fac.id} evidence={[]} canClose={false} restructurePending={restr.map((r: { id: string; note: string }) => ({ id: r.id, note: r.note, canDecide: true }))} /></div>);
  }
  if (!out.length) return null;
  return <div className="stack">{out}</div>;
}

/** Closing-pack confirmations for the tick-box list. */
function confirmationItems(list: Awaited<ReturnType<typeof checklistStatus>>) {
  return list.filter((c) => c.confirmation && c.code !== "INSURANCE_TRANSACTIONS").map((c) => ({ code: c.code, label: c.label, text: c.confirmation!.text, required: c.required, by: c.confirmation!.by, at: c.confirmation!.at ? formatLagos(c.confirmation!.at) : null }));
}
