"use client";
import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import { flushSync, useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Circle, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { FormMessages } from "@/components/forms";
import { AmountInput, DigitsInput, SearchSelect, amountToKobo, formatNaira, groupAmount } from "@/components/inputs";
import { saveRetailDraftAction } from "../../retail-actions";
import { EMPLOYMENT_STATUSES, SALARY_FREQUENCIES } from "@/lib/customer-types";

export interface RetailFormProps {
  /** Takaful insurance debit as a share of the approved amount (basis points), when the instruction is switched on. */
  insuranceBp?: number | null;
  applicationId: string;
  taskId: string;
  ref_: string;
  productName: string;
  profile: "SALARY_EARNER" | "BUSINESS_OWNER";
  profileLabel: string;
  applicantType: "INDIVIDUAL" | "ENTERPRISE" | "LIMITED";
  initiatorRole: string;
  isCorrection: boolean;
  correction: { by: string; reason: string; at: string; stage: string } | null;
  lockVersion: number;
  savedAt: string;
  structure: string | null;
  structures: { code: string; label: string; rate: string; ratePercent: string | null; insurance: string; convention: string; conventionCode: string | null }[];
  limits: { maxAmountKobo: number | null; maxTenorMonths: number | null; minTenorMonths?: number | null; fromAnnual?: boolean; recognitionPercent?: string; ratePercent?: string | null; dsrMax: string | null; denominator: string | null; statementMonths: number | null; payslipMonths: number | null; equityApplies: boolean | null; equityMin: string | null; assetCriteria: string | null; capApplies?: boolean; capMaxPercent?: string | null };
  assetProduct: boolean;
  beneficiaryRequired: boolean;
  data: {
    text: Record<string, string>;
    money: Record<string, string>;
    tenor: string;
    yearsInOperation: string;
    obligations: { lender: string; facilityType: string; monthly: string; outstanding: string }[];
    salaryHistory: { month: string; amount: string }[];
    consents: { code: string; granted: boolean; recordedAt: string | null }[];
  };
  maskedBvn: string | null;
  maskedTin: string | null;
  directors: { id: string; fullName: string; masked: string }[];
  /** The customer's repayment account, captured at origination (used for the direct-debit mandate later). */
  repayment: { bankName: string; accountNumber: string; accountName: string; branch: string; townCity: string } | null;
  vendors: { vendorId: string; vendorName: string; vendorEmail: string | null; accounts: { id: string; label: string; status: string; bank: string; number: string }[] }[];
  locations: { id: string; state: string; city: string; outletType: string; name: string; oss: string | null }[];
  rms: { id: string; label: string }[];
  /** Locations a Relationship Manager (or Team Lead / Unit Head) can originate from. */
  rmLocations: { id: string; label: string }[];
  privacyConsents: { code: string; purpose: string }[];
  readiness: {
    ready: boolean;
    fieldErrors: Record<string, string>;
    blockers: string[];
    matrix: { code: string; label: string; requirement: string; status: string; detail: string; note: string | null; applies: boolean }[];
    photos: { distinctAngles: number; required: number; rmPhotoPresent: boolean; rmPhotoRequired: boolean } | null;
    proposal: { required: boolean; present: boolean; missing: string[]; versionNo: number | null };
    preliminary: { result: string; dsr: string | null; maxPercent: string | null; formula: string[]; checks: { rule: string; pass: boolean; detail: string }[]; source: string | null; monthly: string | null } | null;
    beneficiary: { bank: string; number: string; name: string; status: string; vendor: string; paymentSupported: boolean } | null;
  };
}

const SECTIONS = [
  { id: "customer", label: "Customer", keys: ["daoCode", "branchCode", "customerName", "businessName", "companyName", "registrationNumber", "phone", "email", "businessAddress", "bvn", "tin", "directors", "applicantType"] },
  { id: "repayment", label: "Repayment account", keys: ["repaymentBankName", "repaymentAccountNumber", "repaymentAccountName", "repaymentBranch", "repaymentTownCity"] },
  { id: "work", label: "Employment or business", keys: ["employerName", "statedMonthlySalaryKobo", "salaryHistory", "businessSector", "statedMonthlyTurnoverKobo"] },
  { id: "facility", label: "Facility", keys: ["requestedAmountKobo", "tenorMonths", "structure", "purpose", "assetDescription", "assetCostKobo", "deliveryAddress", "equityContributionKobo"] },
  { id: "affordability", label: "Obligations and DSR", keys: ["incomeBasisKobo", "annualInflowKobo", "otherIncomeKobo", "securityDepositKobo", "proposedMonthlyObligationKobo", "turnoverForCapKobo", "obligations"] },
  { id: "beneficiary", label: "Vendor and beneficiary", keys: ["vendorId", "vendorAccountId"] },
  { id: "origination", label: "Origination", keys: ["outletLocationId", "originationLocationId", "assignedRmId", "consent_"] },
  { id: "documents", label: "Documents", keys: ["doc_", "photos"] },
  { id: "proposal", label: "Credit proposal", keys: ["proposal"] },
  { id: "review", label: "Review and submit", keys: [] },
] as const;

function sectionErrors(errors: Record<string, string>, keys: readonly string[]) {
  return Object.keys(errors).filter((k) => keys.some((x) => k === x || k.startsWith(`${x}.`) || (x.endsWith("_") && k.startsWith(x)))).length;
}

function Field({ id, label, children, hint, error, required }: { id: string; label: string; children: React.ReactNode; hint?: string; error?: string; required?: boolean }) {
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}
        {required && <span className="req" aria-hidden="true"> *</span>}
      </label>
      {children}
      {hint && !error && <span className="hint">{hint}</span>}
      {error && (
        <span className="err" id={`${id}-err`}>
          {error}
        </span>
      )}
    </div>
  );
}

interface InsurancePrompt {
  kobo: number;
  pct: string;
  requestedKobo: number;
}

function Buttons({ isCorrection, setIntent, dirty, insurance, onAdvised }: { isCorrection: boolean; setIntent: (s: string) => void; dirty: boolean; insurance: InsurancePrompt | null; onAdvised: () => void }) {
  const { pending } = useFormStatus();
  const dialog = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const label = pending ? "Submitting…" : isCorrection ? "Save and resubmit" : "Save and submit application";
  return (
    <div className="row">
      <button type="submit" className="btn" disabled={pending} onClick={() => setIntent("save")}>
        {pending ? "Saving…" : dirty ? "Save draft" : "Save draft (no changes)"}
      </button>
      {insurance ? (
        <>
          <button ref={button} type="button" className="btn btn-primary" disabled={pending} onClick={() => dialog.current?.showModal()}>
            {label}
          </button>
          {/* Before submitting: the RM sees the insurance amount so the customer can fund their account in time. */}
          <dialog ref={dialog} className="modal ins-modal" aria-labelledby="ins-t" aria-describedby="ins-d">
            <div className="modal-body">
              <h2 id="ins-t" className="ins-modal-title">
                <ShieldAlert className="icon" aria-hidden="true" /> Insurance: tell your customer now
              </h2>
              <p id="ins-d" style={{ marginTop: 0 }}>
                Ask the customer to credit their <strong>AltBank account</strong> with the insurance amount below. The bank debits it after final approval; if the money is not there, disbursement is delayed.
              </p>
              <div className="ins-modal-amount" data-testid="insurance-funding-amount">
                <span className="small muted">Amount to fund (Takaful, {insurance.pct}%)</span>
                <strong className="tnum">{formatNaira(insurance.kobo)}</strong>
                <span className="small muted tnum">
                  {insurance.pct}% of {formatNaira(insurance.requestedKobo)} requested
                </span>
              </div>
              <ul className="small" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.6 }}>
                <li>If a lower amount is approved, the debit is lower; ARAF shows the final figure after approval.</li>
                <li>Do not collect insurance in cash or into any other account.</li>
              </ul>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => dialog.current?.close()} autoFocus>
                Go back
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  dialog.current?.close();
                  flushSync(() => {
                    setIntent("submit");
                    onAdvised();
                  });
                  button.current?.form?.requestSubmit();
                }}
              >
                I have told the customer, submit
              </button>
            </div>
          </dialog>
        </>
      ) : (
        <button type="submit" className="btn btn-primary" disabled={pending} onClick={() => setIntent("submit")}>
          {label}
        </button>
      )}
    </div>
  );
}

const STATUS_BADGE: Record<string, string> = { RECEIVED: "badge-green", EXCEPTION_APPROVED: "badge-blue", MISSING: "badge-red", REJECTED: "badge-red", EXPIRED: "badge-warn", NOT_APPLICABLE: "" };

export function RetailDraftForm(props: RetailFormProps) {
  const [state, action] = useActionState(saveRetailDraftAction, {});
  const router = useRouter();
  const [t, setT] = useState<Record<string, string>>(props.data.text);
  const [money, setMoney] = useState<Record<string, string>>(props.data.money);
  const [tenor, setTenor] = useState(props.data.tenor);
  const [years, setYears] = useState(props.data.yearsInOperation);
  const [structure, setStructure] = useState(props.structure ?? "");
  const [obligations, setObligations] = useState(props.data.obligations);
  const [salary, setSalary] = useState(props.data.salaryHistory);
  const [consents, setConsents] = useState(props.data.consents);
  const [rep, setRep] = useState({ bankName: props.repayment?.bankName ?? "", accountNumber: props.repayment?.accountNumber ?? "", accountName: props.repayment?.accountName ?? "", branch: props.repayment?.branch ?? "", townCity: props.repayment?.townCity ?? "" });
  const [directors, setDirectors] = useState(props.directors.length ? props.directors.map((d) => ({ id: d.id as string | null, fullName: d.fullName, bvn: "", masked: d.masked })) : [{ id: null as string | null, fullName: "", bvn: "", masked: "" }]);
  const [bvn, setBvn] = useState("");
  const [tin, setTin] = useState("");
  const [intent, setIntentRaw] = useState("save");
  const [insuranceAdvised, setInsuranceAdvised] = useState(false);
  const [attempted, setAttempted] = useState(props.isCorrection);
  const setIntent = (v: string) => {
    if (v === "submit") setAttempted(true);
    setIntentRaw(v);
  };
  // Generated after mount: a key created during render would differ between the server HTML and the client.
  const [key, setKey] = useState("");
  useEffect(() => {
    setKey(crypto.randomUUID());
  }, []);
  const [savedAt, setSavedAt] = useState(props.savedAt);
  const formRef = useRef<HTMLFormElement>(null);
  const T = props.applicantType;
  const salaryProfile = props.profile === "SALARY_EARNER";
  const isDo = props.initiatorRole === "DELIGHT_OFFICER";
  const isRmChannel = !isDo;
  const locationRequired = props.initiatorRole === "RM";

  const snapshot = JSON.stringify({ t, money, tenor, years, structure, obligations, salary, consents, rep, directors: directors.map((d) => [d.fullName, d.bvn]), bvn, tin });
  const [baseline, setBaseline] = useState(snapshot);
  const dirty = snapshot !== baseline;
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);
  useEffect(() => {
    if (state.ok) {
      setKey(crypto.randomUUID());
      setBvn("");
      setTin("");
      const d = state.data as { savedAt?: string } | undefined;
      if (d?.savedAt) setSavedAt(d.savedAt);
      setBaseline(JSON.stringify({ t, money, tenor, years, structure, obligations, salary, consents, rep, directors: directors.map((x) => [x.fullName, ""]), bvn: "", tin: "" }));
      router.refresh();
    }
    if (state.error) formRef.current?.querySelector<HTMLElement>(".alert-error")?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const errors = { ...props.readiness.fieldErrors, ...(state.fields ?? {}) };
  // Inline errors appear once the user has tried to submit (or is correcting); before that the
  // section badges and the review summary show what is outstanding without flooding a new draft with red.
  const fe = (k: string) => (state.fields ?? {})[k] ?? (attempted ? props.readiness.fieldErrors[k] : undefined);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setT({ ...t, [k]: e.target.value });
  const setM = (k: string) => (v: string) => setMoney({ ...money, [k]: v });
  const setR = (k: keyof typeof rep) => (e: React.ChangeEvent<HTMLInputElement>) => setRep({ ...rep, [k]: e.target.value });

  // Dependent location dropdowns: State → Town/City → Outlet type → Outlet
  const selectedLoc = props.locations.find((l) => l.id === t.outletLocationId);
  const [locState, setLocState] = useState(selectedLoc?.state ?? "");
  const [locCity, setLocCity] = useState(selectedLoc?.city ?? "");
  const [locType, setLocType] = useState(selectedLoc?.outletType ?? "");
  const states = [...new Set(props.locations.map((l) => l.state))];
  const cities = [...new Set(props.locations.filter((l) => l.state === locState).map((l) => l.city))];
  const types = [...new Set(props.locations.filter((l) => l.state === locState && l.city === locCity).map((l) => l.outletType))];
  const outlets = props.locations.filter((l) => l.state === locState && l.city === locCity && l.outletType === locType);

  const vendor = props.vendors.find((v) => v.vendorId === t.vendorId);
  const account = vendor?.accounts.find((a) => a.id === t.vendorAccountId);
  const st = props.structures.find((s) => s.code === structure);
  const amountKobo = amountToKobo(money.requestedAmountKobo ?? "");
  // Same rounding as the instruction issued after final approval (insuranceSplit).
  const insuranceKobo = props.insuranceBp && amountKobo ? Math.round((amountKobo * props.insuranceBp) / 10_000) : null;
  const insurancePct = props.insuranceBp ? (props.insuranceBp / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 }) : "";
  const obligationsTotal = useMemo(() => obligations.reduce((s, o) => s + (amountToKobo(o.monthly) ?? 0), 0), [obligations]);

  const payload = JSON.stringify({
    data: {
      daoCode: t.daoCode,
      branchCode: t.branchCode,
      customerName: t.customerName,
      businessName: t.businessName,
      companyName: t.companyName,
      registrationNumber: t.registrationNumber,
      phone: t.phone,
      email: t.email,
      businessAddress: t.businessAddress,
      deliveryAddress: t.deliveryAddress,
      employerName: t.employerName,
      employmentConfirmationRef: t.employmentConfirmationRef,
      jobTitle: t.jobTitle,
      employmentStatus: t.employmentStatus,
      salaryFrequency: t.salaryFrequency,
      employmentStartDate: t.employmentStartDate,
      businessSector: t.businessSector,
      purpose: t.purpose,
      assetDescription: t.assetDescription,
      incomeBasisNote: t.incomeBasisNote,
      vendorId: t.vendorId || null,
      vendorAccountId: t.vendorAccountId || null,
      outletLocationId: t.outletLocationId || null,
      originationLocationId: t.originationLocationId || null,
      assignedRmId: t.assignedRmId || null,
      consents: consents.map((c) => ({ ...c, recordedAt: c.granted ? (c.recordedAt ?? new Date().toISOString()) : null })),
    },
    money,
    obligations,
    salaryHistory: salary,
    directors: directors.map((d) => ({ id: d.id, fullName: d.fullName, bvn: d.bvn })),
    bvn,
    tin,
    structure,
    tenor,
    yearsInOperation: years,
    repayment: rep,
    expectedLockVersion: props.lockVersion,
  });

  const r = props.readiness;
  const dsrCheck = r.preliminary?.checks.find((c) => c.rule.startsWith("DSR within"));
  const dsrPass = dsrCheck?.pass;
  return (
    <div className="form-layout">
      <nav className="form-steps" aria-label="Application sections">
        <ol>
          {SECTIONS.filter((s) => s.id !== "origination" || isDo || isRmChannel || props.privacyConsents.length > 0).map((s) => {
            const n = s.id === "review" ? (r.ready ? 0 : Object.keys(errors).length + r.blockers.length) : sectionErrors(errors, s.keys);
            const done = s.id === "review" ? r.ready : n === 0;
            return (
              <li key={s.id}>
                <a href={`#${s.id}`}>
                  <span className={`tick ${done ? "ok" : "no"}`} aria-hidden="true">{done ? <CheckCircle2 className="icon" /> : <Circle className="icon" />}</span>
                  {s.label}
                  {n > 0 && <span className="badge badge-red">{n}</span>}
                  <span className="sr-only">{done ? "(complete)" : `(${n} item${n === 1 ? "" : "s"} outstanding)`}</span>
                </a>
              </li>
            );
          })}
        </ol>
        <p className="save-state small" role="status" aria-live="polite">
          {dirty ? <span className="badge badge-warn">Unsaved changes</span> : <span className="badge badge-green">Saved</span>} <span className="muted">Last saved {savedAt}</span>
        </p>
      </nav>

      <form ref={formRef} action={action} className="stack form-main" noValidate>
        {props.correction && (
          <div className="alert alert-warn" role="alert" tabIndex={-1}>
            <AlertTriangle className="icon" aria-hidden="true" />
            <span>
              <strong>Correction requested</strong> at {props.correction.stage} by {props.correction.by} ({props.correction.at}): {props.correction.reason}
            </span>
          </div>
        )}
        {props.isCorrection && (
          <div className="field">
            <label htmlFor="reworkNote">What did you change? (shown to the reviewers)</label>
            <textarea id="reworkNote" name="reworkNote" rows={3} placeholder="Describe the rework you completed so the reviewer can check it quickly." />
          </div>
        )}
        <input type="hidden" name="applicationId" value={props.applicationId} />
        <input type="hidden" name="taskId" value={props.taskId} />
        <input type="hidden" name="idempotencyKey" value={key} />
        <input type="hidden" name="intent" value={intent} />
        <input type="hidden" name="insuranceAdvised" value={insuranceAdvised ? "1" : ""} />
        <input type="hidden" name="payload" value={payload} />
        <FormMessages state={state.ok ? { ...state, message: intent === "save" ? "Draft saved." : state.message } : state} />

        {/* ------------------------------------------------ customer */}
        <section className="card" id="customer" aria-labelledby="h-customer">
          <h2 id="h-customer">Customer</h2>
          <p className="small muted">{props.productName} · {props.profileLabel} · {T === "LIMITED" ? "Limited company" : T === "ENTERPRISE" ? "Enterprise" : "Individual"}</p>
          {fe("applicantType") && <p className="err">{fe("applicantType")}</p>}
          <div className="grid-2">
            <Field id="daoCode" label="DAO code" required error={fe("daoCode")}>
              <input id="daoCode" value={t.daoCode ?? ""} onChange={set("daoCode")} aria-invalid={!!fe("daoCode")} autoComplete="off" maxLength={30} style={{ textTransform: "uppercase" }} />
            </Field>
            <Field id="branchCode" label="Branch code" required error={fe("branchCode")}>
              <input id="branchCode" value={t.branchCode ?? ""} onChange={set("branchCode")} aria-invalid={!!fe("branchCode")} autoComplete="off" maxLength={12} style={{ textTransform: "uppercase" }} />
            </Field>
            {T === "LIMITED" ? (
              <Field id="companyName" label="Company name" required error={fe("companyName")}>
                <input id="companyName" value={t.companyName} onChange={set("companyName")} aria-invalid={!!fe("companyName")} />
              </Field>
            ) : (
              <Field id="customerName" label={T === "ENTERPRISE" ? "Proprietor legal name" : "Customer full name"} required error={fe("customerName")}>
                <input id="customerName" value={t.customerName} onChange={set("customerName")} aria-invalid={!!fe("customerName")} autoComplete="off" />
              </Field>
            )}
            {T === "ENTERPRISE" && (
              <Field id="businessName" label="Registered business name" required error={fe("businessName")}>
                <input id="businessName" value={t.businessName} onChange={set("businessName")} aria-invalid={!!fe("businessName")} />
              </Field>
            )}
            {T !== "INDIVIDUAL" && (
              <Field id="registrationNumber" label="CAC registration number" hint="BN or RC number, e.g. RC1234567" required error={fe("registrationNumber")}>
                <input id="registrationNumber" value={t.registrationNumber} onChange={set("registrationNumber")} aria-invalid={!!fe("registrationNumber")} />
              </Field>
            )}
            <Field id="phone" label="Phone number" required>
              <DigitsInput id="phone" kind="tel" value={t.phone} onChange={(v) => setT({ ...t, phone: v })} serverError={fe("phone")} placeholder="08031234567" />
            </Field>
            <Field id="email" label="Email (optional)" error={fe("email")}>
              <input id="email" type="email" value={t.email} onChange={set("email")} aria-invalid={!!fe("email")} />
            </Field>
            <Field id="businessAddress" label={salaryProfile ? "Customer address" : "Business address"} hint="Where the customer lives or trades (not the outlet)." required error={fe("businessAddress")}>
              <input id="businessAddress" value={t.businessAddress} onChange={set("businessAddress")} aria-invalid={!!fe("businessAddress")} />
            </Field>
            {T !== "LIMITED" && (
              <Field id="bvn" label={T === "ENTERPRISE" ? "Proprietor BVN" : "BVN"} required>
                <DigitsInput id="bvn" kind="bvn" value={bvn} onChange={setBvn} serverError={fe("bvn")} placeholder={props.maskedBvn ? `Saved: ${props.maskedBvn} (leave blank to keep)` : "11 digits"} />
              </Field>
            )}
            {T !== "INDIVIDUAL" && (
              <Field id="tin" label="TIN (optional)" hint={props.maskedTin ? `Saved: ${props.maskedTin}` : "Tax identification number"} error={fe("tin")}>
                <input id="tin" value={tin} onChange={(e) => setTin(e.target.value)} autoComplete="off" />
              </Field>
            )}
          </div>
          {T === "LIMITED" && (
            <fieldset className="subfield">
              <legend>Directors ({directors.length})</legend>
              {fe("directors") && <p className="err">{fe("directors")}</p>}
              {directors.map((x, i) => (
                <div className="grid-2" key={i} style={{ alignItems: "start" }}>
                  <Field id={`directors.${i}.fullName`} label={`Director ${i + 1} full name`} error={fe(`directors.${i}.fullName`)}>
                    <input id={`directors.${i}.fullName`} value={x.fullName} onChange={(e) => setDirectors(directors.map((y, j) => (j === i ? { ...y, fullName: e.target.value } : y)))} />
                  </Field>
                  <Field id={`directors.${i}.bvn`} label="Director BVN">
                    <DigitsInput id={`directors.${i}.bvn`} kind="bvn" value={x.bvn} serverError={fe(`directors.${i}.bvn`)} placeholder={x.masked ? `Saved: ${x.masked}` : "11 digits"} onChange={(v) => setDirectors(directors.map((y, j) => (j === i ? { ...y, bvn: v } : y)))} />
                  </Field>
                </div>
              ))}
              <div className="row">
                <button type="button" className="btn btn-sm" onClick={() => setDirectors([...directors, { id: null, fullName: "", bvn: "", masked: "" }])}>
                  <Plus className="icon" aria-hidden="true" /> Add director
                </button>
                {directors.length > 1 && (
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDirectors(directors.slice(0, -1))}>
                    Remove last director
                  </button>
                )}
              </div>
            </fieldset>
          )}
        </section>

        {/* ------------------------------------------------ repayment account */}
        <section className="card" id="repayment" aria-labelledby="h-repayment">
          <h2 id="h-repayment">Customer repayment account</h2>
          <p className="small muted">
            The customer&apos;s bank account for repayments. It is used to prepare the direct-debit mandate and Remita set-up. Enter the 10-digit account number now,
            or add it before the offer is prepared.
          </p>
          <div className="grid-2">
            <Field id="repaymentBankName" label="Customer's bank" error={fe("repaymentBankName")}>
              <input id="repaymentBankName" value={rep.bankName} onChange={setR("bankName")} aria-invalid={!!fe("repaymentBankName")} autoComplete="off" />
            </Field>
            <Field id="repaymentAccountNumber" label="Account number" hint="10 digits" error={fe("repaymentAccountNumber")}>
              <input
                id="repaymentAccountNumber"
                inputMode="numeric"
                value={rep.accountNumber}
                onChange={(e) => setRep({ ...rep, accountNumber: e.target.value.replace(/\D/g, "").slice(0, 10) })}
                aria-invalid={!!fe("repaymentAccountNumber")}
                autoComplete="off"
              />
            </Field>
            <Field id="repaymentAccountName" label="Account name" error={fe("repaymentAccountName")}>
              <input id="repaymentAccountName" value={rep.accountName} onChange={setR("accountName")} aria-invalid={!!fe("repaymentAccountName")} autoComplete="off" />
            </Field>
            <Field id="repaymentBranch" label="Branch (optional)">
              <input id="repaymentBranch" value={rep.branch} onChange={setR("branch")} autoComplete="off" />
            </Field>
            <Field id="repaymentTownCity" label="Town / city (optional)">
              <input id="repaymentTownCity" value={rep.townCity} onChange={setR("townCity")} autoComplete="off" />
            </Field>
          </div>
        </section>

        {/* ------------------------------------------------ employment / business */}
        <section className="card" id="work" aria-labelledby="h-work">
          <h2 id="h-work">{salaryProfile ? "Employment and salary" : "Business profile"}</h2>
          {salaryProfile ? (
            <>
              <div className="grid-2">
                <Field id="employerName" label="Employer" required error={fe("employerName")}>
                  <input id="employerName" value={t.employerName} onChange={set("employerName")} aria-invalid={!!fe("employerName")} />
                </Field>
                <Field id="jobTitle" label="Job title">
                  <input id="jobTitle" value={t.jobTitle} onChange={set("jobTitle")} />
                </Field>
                <Field id="employmentStatus" label="Employment status" hint="Optional">
                  <select id="employmentStatus" value={t.employmentStatus} onChange={set("employmentStatus")}>
                    <option value="">Not stated</option>
                    {EMPLOYMENT_STATUSES.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field id="salaryFrequency" label="Salary paid" hint="Optional">
                  <select id="salaryFrequency" value={t.salaryFrequency} onChange={set("salaryFrequency")}>
                    <option value="">Not stated</option>
                    {SALARY_FREQUENCIES.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field id="employmentStartDate" label="Employed since">
                  <input id="employmentStartDate" type="date" value={t.employmentStartDate} onChange={set("employmentStartDate")} />
                </Field>
                <Field id="employmentConfirmationRef" label="Employment confirmation reference" hint="Letter or HR reference; upload the confirmation under Documents.">
                  <input id="employmentConfirmationRef" value={t.employmentConfirmationRef} onChange={set("employmentConfirmationRef")} />
                </Field>
                <Field id="statedMonthlySalaryKobo" label="Monthly net salary" required error={fe("statedMonthlySalaryKobo")}>
                  <AmountInput id="statedMonthlySalaryKobo" value={money.statedMonthlySalaryKobo ?? ""} onChange={setM("statedMonthlySalaryKobo")} invalid={!!fe("statedMonthlySalaryKobo")} />
                </Field>
              </div>
              <fieldset className="subfield">
                <legend>Salary history{props.limits.payslipMonths ? ` (at least ${props.limits.payslipMonths} months)` : ""}</legend>
                {fe("salaryHistory") && <p className="err">{fe("salaryHistory")}</p>}
                {salary.map((s, i) => (
                  <div className="row" key={i} style={{ alignItems: "end" }}>
                    <Field id={`salaryHistory.${i}.month`} label={`Month ${i + 1}`} error={fe(`salaryHistory.${i}.month`)}>
                      <input id={`salaryHistory.${i}.month`} type="month" value={s.month} onChange={(e) => setSalary(salary.map((x, j) => (j === i ? { ...x, month: e.target.value } : x)))} />
                    </Field>
                    <Field id={`salaryHistory.${i}.amount`} label="Net salary" error={fe(`salaryHistory.${i}.amount`)}>
                      <AmountInput id={`salaryHistory.${i}.amount`} value={s.amount} onChange={(v) => setSalary(salary.map((x, j) => (j === i ? { ...x, amount: v } : x)))} />
                    </Field>
                    <button type="button" className="btn btn-sm btn-ghost" aria-label={`Remove month ${i + 1}`} onClick={() => setSalary(salary.filter((_, j) => j !== i))}>
                      <Trash2 className="icon" aria-hidden="true" />
                    </button>
                  </div>
                ))}
                <button type="button" className="btn btn-sm" onClick={() => setSalary([...salary, { month: "", amount: "" }])}>
                  <Plus className="icon" aria-hidden="true" /> Add month
                </button>
              </fieldset>
            </>
          ) : (
            <div className="grid-2">
              <Field id="businessSector" label="Business sector" required error={fe("businessSector")}>
                <input id="businessSector" value={t.businessSector} onChange={set("businessSector")} aria-invalid={!!fe("businessSector")} placeholder="e.g. Textiles retail" />
              </Field>
              <Field id="yearsInOperation" label="Years in operation">
                <input id="yearsInOperation" inputMode="numeric" value={years} onChange={(e) => setYears(e.target.value.replace(/\D/g, "").slice(0, 3))} />
              </Field>
              <Field id="statedMonthlyTurnoverKobo" label="Average monthly turnover" hint="From the customer's statements." required error={fe("statedMonthlyTurnoverKobo")}>
                <AmountInput id="statedMonthlyTurnoverKobo" value={money.statedMonthlyTurnoverKobo ?? ""} onChange={setM("statedMonthlyTurnoverKobo")} invalid={!!fe("statedMonthlyTurnoverKobo")} />
              </Field>
            </div>
          )}
        </section>

        {/* ------------------------------------------------ facility */}
        <section className="card" id="facility" aria-labelledby="h-facility">
          <h2 id="h-facility">Facility</h2>
          <div className="grid-2">
            <Field id="requestedAmountKobo" label="Requested amount" required hint={`${props.limits.maxAmountKobo !== null ? `Maximum ${formatNaira(props.limits.maxAmountKobo)}` : "Maximum not configured yet"}${insuranceKobo ? ` · Insurance ${formatNaira(insuranceKobo)} (${insurancePct}%): the customer should fund their AltBank account with it` : ""}`} error={fe("requestedAmountKobo") ?? (amountKobo !== null && props.limits.maxAmountKobo !== null && amountKobo > props.limits.maxAmountKobo ? `The maximum for this product is ${formatNaira(props.limits.maxAmountKobo)}.` : undefined)}>
              <AmountInput id="requestedAmountKobo" value={money.requestedAmountKobo ?? ""} onChange={setM("requestedAmountKobo")} invalid={!!fe("requestedAmountKobo")} max={props.limits.maxAmountKobo} />
            </Field>
            <Field id="tenorMonths" label="Tenor (months)" required hint={props.limits.maxTenorMonths !== null ? `1 to ${props.limits.maxTenorMonths} months` : "Maximum not configured yet"} error={fe("tenorMonths")}>
              <input id="tenorMonths" inputMode="numeric" value={tenor} onChange={(e) => setTenor(e.target.value.replace(/\D/g, "").slice(0, 3))} aria-invalid={!!fe("tenorMonths")} />
            </Field>
          </div>
          {props.structures.length > 0 && (
            <fieldset className="subfield">
              <legend>Financing structure</legend>
              {fe("structure") && <p className="err">{fe("structure")}</p>}
              <div className="choice-grid">
                {props.structures.map((s) => (
                  <label key={s.code} className="type-card">
                    <input type="radio" name="structure-choice" value={s.code} checked={structure === s.code} onChange={() => setStructure(s.code)} />
                    <span className="choice">
                      <strong>
                        {s.label} · {s.rate}
                      </strong>
                      <span>{s.insurance}</span>
                      <span className="small muted">{s.convention}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <Field id="purpose" label="Purpose of the financing" required error={fe("purpose")}>
            <textarea id="purpose" rows={2} value={t.purpose} onChange={set("purpose")} aria-invalid={!!fe("purpose")} />
          </Field>
          {props.assetProduct && (
            <div className="grid-2">
              <Field id="assetDescription" label="Asset or solution" hint={props.limits.assetCriteria ? `Eligibility: ${props.limits.assetCriteria}` : "e.g. make, model and year; or system capacity"} required error={fe("assetDescription")}>
                <input id="assetDescription" value={t.assetDescription} onChange={set("assetDescription")} aria-invalid={!!fe("assetDescription")} />
              </Field>
              <Field id="assetCostKobo" label="Asset cost (invoice or quotation)" required error={fe("assetCostKobo")}>
                <AmountInput id="assetCostKobo" value={money.assetCostKobo ?? ""} onChange={setM("assetCostKobo")} invalid={!!fe("assetCostKobo")} />
              </Field>
              <Field id="deliveryAddress" label="Delivery or installation address" hint="Separate from the outlet and the customer's address where different." required error={fe("deliveryAddress")}>
                <input id="deliveryAddress" value={t.deliveryAddress} onChange={set("deliveryAddress")} aria-invalid={!!fe("deliveryAddress")} />
              </Field>
              {props.limits.equityApplies && (
                <Field id="equityContributionKobo" label={`Customer equity contribution${props.limits.equityMin ? ` (minimum ${props.limits.equityMin}%)` : ""}`} required error={fe("equityContributionKobo")}>
                  <AmountInput id="equityContributionKobo" value={money.equityContributionKobo ?? ""} onChange={setM("equityContributionKobo")} />
                </Field>
              )}
            </div>
          )}
          {st && (
            <p className="summary-box small" style={{ margin: 0 }}>
              <strong>Insurance responsibility:</strong> {st.insurance}. This is shown on the assessment, the approval summary and the offer.
            </p>
          )}
        </section>

        {/* ------------------------------------------------ obligations + DSR */}
        <section className="card" id="affordability" aria-labelledby="h-aff">
          <h2 id="h-aff">Existing obligations and preliminary DSR</h2>
          <p className="small muted">
            DSR = (existing monthly obligations + proposed monthly repayment) ÷ {props.limits.denominator ?? "the configured income basis"} × 100. Threshold: {props.limits.dsrMax ? `${props.limits.dsrMax}%` : "not configured"}.
          </p>
          <fieldset className="subfield">
            <legend>Existing financial obligations (monthly)</legend>
            {obligations.length === 0 && <p className="small muted" style={{ margin: 0 }}>No existing obligations recorded. Add every loan or facility the customer is repaying.</p>}
            {obligations.map((o, i) => (
              <div className="obligation" key={i}>
                <Field id={`obligations.${i}.lender`} label="Lender" error={fe(`obligations.${i}.lender`)}>
                  <input id={`obligations.${i}.lender`} value={o.lender} onChange={(e) => setObligations(obligations.map((x, j) => (j === i ? { ...x, lender: e.target.value } : x)))} />
                </Field>
                <Field id={`obligations.${i}.facilityType`} label="Facility type">
                  <input id={`obligations.${i}.facilityType`} value={o.facilityType} onChange={(e) => setObligations(obligations.map((x, j) => (j === i ? { ...x, facilityType: e.target.value } : x)))} />
                </Field>
                <Field id={`obligations.${i}.monthly`} label="Monthly repayment" error={fe(`obligations.${i}.monthly`)}>
                  <AmountInput id={`obligations.${i}.monthly`} value={o.monthly} onChange={(v) => setObligations(obligations.map((x, j) => (j === i ? { ...x, monthly: v } : x)))} />
                </Field>
                <button type="button" className="btn btn-sm btn-ghost" aria-label={`Remove obligation ${i + 1}`} onClick={() => setObligations(obligations.filter((_, j) => j !== i))}>
                  <Trash2 className="icon" aria-hidden="true" />
                </button>
              </div>
            ))}
            <div className="row">
              <button type="button" className="btn btn-sm" onClick={() => setObligations([...obligations, { lender: "", facilityType: "", monthly: "", outstanding: "" }])}>
                <Plus className="icon" aria-hidden="true" /> Add obligation
              </button>
              <span className="spacer" />
              <strong className="tnum">Total existing: {formatNaira(obligationsTotal)} / month</strong>
            </div>
          </fieldset>
          <div className="grid-2">
            {props.limits.fromAnnual ? (
              <Field id="annualInflowKobo" label="Verified annual inflow" required hint={`Average monthly inflow = annual inflow × ${props.limits.recognitionPercent ?? "100"}% ÷ 12`} error={fe("annualInflowKobo")}>
                <AmountInput id="annualInflowKobo" value={money.annualInflowKobo ?? ""} onChange={setM("annualInflowKobo")} invalid={!!fe("annualInflowKobo")} />
              </Field>
            ) : (
              <Field id="incomeBasisKobo" label={`Income basis for DSR${props.limits.denominator ? ` (${props.limits.denominator})` : ""}`} required error={fe("incomeBasisKobo")}>
                <AmountInput id="incomeBasisKobo" value={money.incomeBasisKobo ?? ""} onChange={setM("incomeBasisKobo")} invalid={!!fe("incomeBasisKobo")} />
              </Field>
            )}
            <Field id="otherIncomeKobo" label="Other verified monthly income (optional)" hint="Added to the income used for DSR. Keep the evidence on file." error={fe("otherIncomeKobo")}>
              <AmountInput id="otherIncomeKobo" value={money.otherIncomeKobo ?? ""} onChange={setM("otherIncomeKobo")} invalid={!!fe("otherIncomeKobo")} />
            </Field>
            <Field id="securityDepositKobo" label="Security deposit (optional)" hint="Paid by the customer and deducted from the facility amount before the markup is calculated." error={fe("securityDepositKobo")}>
              <AmountInput id="securityDepositKobo" value={money.securityDepositKobo ?? ""} onChange={setM("securityDepositKobo")} invalid={!!fe("securityDepositKobo")} />
            </Field>
            <Field id="proposedMonthlyObligationKobo" label="Proposed monthly repayment (estimate)" hint="Used only until the rate convention is configured; afterwards it is calculated from the terms.">
              <AmountInput id="proposedMonthlyObligationKobo" value={money.proposedMonthlyObligationKobo ?? ""} onChange={setM("proposedMonthlyObligationKobo")} />
            </Field>
            <Field id="incomeBasisNote" label="How the income basis was derived">
              <input id="incomeBasisNote" value={t.incomeBasisNote} onChange={set("incomeBasisNote")} placeholder="e.g. average of last 6 months' salary credits" />
            </Field>
            {props.limits.capApplies && (
              <Field
                id="turnoverForCapKobo"
                label="Turnover for principal cap"
                hint={props.limits.capMaxPercent ? `The principal must be within ${props.limits.capMaxPercent}% of this turnover (separate from DSR).` : "The turnover the principal is measured against (separate from DSR)."}
                required
                error={fe("turnoverForCapKobo")}
              >
                <AmountInput id="turnoverForCapKobo" value={money.turnoverForCapKobo ?? ""} onChange={setM("turnoverForCapKobo")} invalid={!!fe("turnoverForCapKobo")} />
              </Field>
            )}
          </div>
          <LiveAffordability
            annualInflowKobo={amountToKobo(money.annualInflowKobo ?? "")}
            incomeBasisKobo={amountToKobo(money.incomeBasisKobo ?? "")}
            otherIncomeKobo={amountToKobo(money.otherIncomeKobo ?? "")}
            depositKobo={amountToKobo(money.securityDepositKobo ?? "")}
            fromAnnual={!!props.limits.fromAnnual}
            recognitionPercent={props.limits.recognitionPercent ?? "100"}
            existingKobo={obligationsTotal}
            proposedKobo={amountToKobo(money.proposedMonthlyObligationKobo ?? "")}
            requestedKobo={amountKobo}
            tenor={Number.parseInt(tenor, 10) || null}
            minTenor={props.limits.minTenorMonths ?? null}
            ratePercent={st?.ratePercent ?? null}
            rateConvention={st?.conventionCode ?? null}
            dsrMax={props.limits.dsrMax}
            capApplies={!!props.limits.capApplies}
            capMaxPercent={props.limits.capMaxPercent ?? null}
            turnoverForCapKobo={amountToKobo(money.turnoverForCapKobo ?? "")}
          />
          {r.preliminary && (
            <div className={`dsr-box ${r.preliminary.result === "BLOCKED" && dsrPass === undefined ? "blocked" : dsrPass ? "pass" : "fail"}`} role="status">
              <div className="dsr-figure">
                <span className="small muted">Preliminary DSR (last saved)</span>
                <strong className="tnum">{r.preliminary.dsr ? `${r.preliminary.dsr}%` : "—"}</strong>
                <span className="small">threshold {r.preliminary.maxPercent ?? "not configured"}% · DSR {dsrPass === undefined ? r.preliminary.result : dsrPass ? "PASS" : "FAIL"}</span>
              </div>
              <ul className="small">
                {r.preliminary.formula.map((f) => (
                  <li key={f}>{f}</li>
                ))}
                {r.preliminary.checks.filter((c) => !c.pass).map((c) => (
                  <li key={c.rule} className="err">
                    {c.rule}: {c.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        {/* ------------------------------------------------ beneficiary */}
        {props.beneficiaryRequired && (
          <section className="card" id="beneficiary" aria-labelledby="h-ben">
            <h2 id="h-ben">Vendor and beneficiary account</h2>
            <div className="grid-2">
              <Field id="vendorId" label="Vendor" required error={fe("vendorId")}>
                <SearchSelect
                  id="vendorId"
                  value={t.vendorId ?? ""}
                  onChange={(v) => setT({ ...t, vendorId: v, vendorAccountId: "" })}
                  options={props.vendors.map((v) => ({ value: v.vendorId, label: v.vendorName, hint: v.vendorEmail ?? undefined }))}
                  placeholder="Search vendors"
                  invalid={!!fe("vendorId")}
                />
              </Field>
              <Field id="vendorAccountId" label="Approved bank account" required error={fe("vendorAccountId")}>
                <select id="vendorAccountId" value={t.vendorAccountId ?? ""} onChange={set("vendorAccountId")} disabled={!vendor} aria-invalid={!!fe("vendorAccountId")}>
                  <option value="">{vendor ? "Select the account…" : "Select a vendor first"}</option>
                  {vendor?.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.bank} · {a.number} · {a.label}
                      {a.status !== "VERIFIED" ? ` (${a.status.toLowerCase().replace("_", " ")})` : ""}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {account && (
              <dl className="kv-inline">
                <div>
                  <dt>Bank</dt>
                  <dd>{account.bank}</dd>
                </div>
                <div>
                  <dt>Account number</dt>
                  <dd className="mono">{account.number}</dd>
                </div>
                <div>
                  <dt>Account name</dt>
                  <dd>{account.label}</dd>
                </div>
                <div>
                  <dt>Verification</dt>
                  <dd>
                    <span className={`badge ${account.status === "VERIFIED" ? "badge-green" : "badge-warn"}`}>{account.status === "UNAVAILABLE" ? "Pending manual verification (no name-enquiry integration)" : account.status}</span>
                  </dd>
                </div>
              </dl>
            )}
            {vendor?.vendorEmail && <p className="small muted" style={{ margin: 0 }}>Vendor email: {vendor.vendorEmail}. Upload the vendor&apos;s confirmation email under Documents.</p>}
          </section>
        )}

        {/* ------------------------------------------------ origination */}
        {(isDo || isRmChannel || props.privacyConsents.length > 0) && (
          <section className="card" id="origination" aria-labelledby="h-orig">
            <h2 id="h-orig">Origination</h2>
            {isDo && (
              <>
                <p className="small muted">Originating outlet (routes the request to its Outlet Service Supervisor). Kept separate from the customer and delivery addresses.</p>
                <div className="grid-4">
                  <Field id="loc-state" label="State" required>
                    <select id="loc-state" value={locState} onChange={(e) => { setLocState(e.target.value); setLocCity(""); setLocType(""); setT({ ...t, outletLocationId: "" }); }}>
                      <option value="">Choose…</option>
                      {states.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </Field>
                  <Field id="loc-city" label="Town or city" required>
                    <select id="loc-city" value={locCity} disabled={!locState} onChange={(e) => { setLocCity(e.target.value); setLocType(""); setT({ ...t, outletLocationId: "" }); }}>
                      <option value="">{locState ? "Choose…" : "Choose a state first"}</option>
                      {cities.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </Field>
                  <Field id="loc-type" label="Outlet type" required>
                    <select id="loc-type" value={locType} disabled={!locCity} onChange={(e) => { setLocType(e.target.value); setT({ ...t, outletLocationId: "" }); }}>
                      <option value="">{locCity ? "Choose…" : "Choose a town first"}</option>
                      {types.map((s) => <option key={s} value={s}>{s === "ALTBOX" ? "Altbox" : s === "ALTSHOP" ? "Altshop" : s === "ALTLOUNGE" ? "AltLounge" : "Branch"}</option>)}
                    </select>
                  </Field>
                  <Field id="outletLocationId" label="Outlet" required error={fe("outletLocationId")}>
                    <select id="outletLocationId" value={t.outletLocationId ?? ""} disabled={!locType} onChange={set("outletLocationId")} aria-invalid={!!fe("outletLocationId")}>
                      <option value="">{locType ? "Choose…" : "Choose an outlet type first"}</option>
                      {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}{o.oss ? "" : " (no supervisor mapped)"}</option>)}
                    </select>
                  </Field>
                </div>
                <Field id="assignedRmId" label="Assigned Relationship Manager" hint="Supplies the RM credit proposal, the business-visit evidence and the photograph with the business." required error={fe("assignedRmId")}>
                  <SearchSelect id="assignedRmId" value={t.assignedRmId ?? ""} onChange={(v) => setT({ ...t, assignedRmId: v })} options={props.rms.map((x) => ({ value: x.id, label: x.label }))} placeholder="Search Relationship Managers" invalid={!!fe("assignedRmId")} />
                </Field>
              </>
            )}
            {isRmChannel && (
              <Field id="originationLocationId" label="Your location" required={locationRequired} hint="The Branch or AltLounge you are originating this request from. Used for performance and portfolio reporting by location; it does not change the approval route." error={fe("originationLocationId")}>
                <SearchSelect id="originationLocationId" value={t.originationLocationId ?? ""} onChange={(v) => setT({ ...t, originationLocationId: v })} options={props.rmLocations.map((x) => ({ value: x.id, label: x.label }))} placeholder="Search locations" invalid={!!fe("originationLocationId")} />
              </Field>
            )}
            {props.privacyConsents.map((c) => (
              <label key={c.code} className="check">
                <input type="checkbox" checked={!!consents.find((x) => x.code === c.code)?.granted} onChange={(e) => setConsents([...consents.filter((x) => x.code !== c.code), { code: c.code, granted: e.target.checked, recordedAt: null }])} />
                <span>
                  Customer permission recorded: {c.purpose}
                  {fe(`consent_${c.code}`) && <span className="err"> {fe(`consent_${c.code}`)}</span>}
                </span>
              </label>
            ))}
          </section>
        )}

        {/* ------------------------------------------------ documents (status; uploads are below the form) */}
        <section className="card" id="documents" aria-labelledby="h-docs">
          <h2 id="h-docs">Required documents</h2>
          <div className="table-wrap">
          <table className="data responsive matrix">
            <caption className="sr-only">Document requirements for this product and profile</caption>
            <thead>
              <tr>
                <th scope="col">Document</th>
                <th scope="col">Requirement</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {r.matrix.map((m) => (
                <tr key={m.code}>
                  <td data-label="Document">
                    {m.label}
                    {m.note && <div className="small muted">{m.note}</div>}
                  </td>
                  <td className="small" data-label="Requirement">{m.applies ? m.requirement.toLowerCase() : "not required at this amount"}</td>
                  <td data-label="Status">
                    <span className={`badge ${STATUS_BADGE[m.status] ?? ""}`}>{m.status.replace("_", " ").toLowerCase()}</span>
                    <div className="small muted">{m.detail}</div>
                  </td>
                </tr>
              ))}
              {r.photos && (
                <tr>
                  <td data-label="Document">Business photographs</td>
                  <td className="small" data-label="Requirement">At least {r.photos.required} distinct angles{r.photos.rmPhotoRequired ? " + RM with the business" : ""}</td>
                  <td data-label="Status">
                    <span className={`badge ${r.photos.distinctAngles >= r.photos.required && (!r.photos.rmPhotoRequired || r.photos.rmPhotoPresent) ? "badge-green" : "badge-red"}`}>
                      {r.photos.distinctAngles} angle{r.photos.distinctAngles === 1 ? "" : "s"}
                      {r.photos.rmPhotoRequired ? (r.photos.rmPhotoPresent ? " · RM photo present" : " · RM photo missing") : ""}
                    </span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
          <p className="small muted" style={{ marginBottom: 0 }}>Upload documents in the panel below this form. Statements and payslips need their coverage dates; photographs need their angle.</p>
        </section>

        {/* ------------------------------------------------ review */}
        <section className="card" id="review" aria-labelledby="h-review">
          <h2 id="h-review">Review and submit</h2>
          <dl className="review-list">
            <div><dt>Customer</dt><dd>{T === "LIMITED" ? t.companyName : t.customerName}{t.businessName ? ` trading as ${t.businessName}` : ""} · {t.phone || "no phone"} <a href="#customer">Edit</a></dd></div>
            <div><dt>Facility</dt><dd>{money.requestedAmountKobo ? `₦${groupAmount(money.requestedAmountKobo)}` : "amount missing"} over {tenor || "?"} months{st ? ` · ${st.label} ${st.rate}` : ""} <a href="#facility">Edit</a></dd></div>
            <div><dt>DSR</dt><dd>{r.preliminary?.dsr ? `${r.preliminary.dsr}% (threshold ${r.preliminary.maxPercent ?? "?"}%)` : "not calculated yet"} <a href="#affordability">Edit</a></dd></div>
            <div><dt>Repayment account</dt><dd>{rep.accountNumber ? `${rep.bankName} · ${rep.accountNumber}` : "not entered (can be added before the offer is prepared)"} <a href="#repayment">Edit</a></dd></div>
            {props.beneficiaryRequired && <div><dt>Beneficiary</dt><dd>{account ? `${vendor?.vendorName} · ${account.bank} · ${account.number}` : "not selected"} <a href="#beneficiary">Edit</a></dd></div>}
            {isRmChannel && <div><dt>Location</dt><dd>{props.rmLocations.find((l) => l.id === t.originationLocationId)?.label ?? "not selected"} <a href="#origination">Edit</a></dd></div>}
            {isDo && <div><dt>Outlet / RM</dt><dd>{props.locations.find((l) => l.id === t.outletLocationId)?.name ?? "outlet not selected"} · {props.rms.find((x) => x.id === t.assignedRmId)?.label ?? "RM not assigned"} <a href="#origination">Edit</a></dd></div>}
            <div><dt>Credit proposal</dt><dd>{r.proposal.required ? (r.proposal.present ? `version ${r.proposal.versionNo}${r.proposal.missing.length ? ` (incomplete: ${r.proposal.missing.join(", ")})` : ""}` : "not written yet") : "not required"} <a href="#proposal">Edit</a></dd></div>
          </dl>
          {(Object.keys(r.fieldErrors).length > 0 || r.blockers.length > 0) && (
            <div className="alert alert-error" role="status">
              <AlertTriangle className="icon" aria-hidden="true" />
              <div>
                <strong>Before you can submit ({Object.keys(r.fieldErrors).length + r.blockers.length} item{Object.keys(r.fieldErrors).length + r.blockers.length === 1 ? "" : "s"}, as last saved):</strong>
                <ul>
                  {r.blockers.map((b) => <li key={b}>{b}</li>)}
                  {Object.entries(r.fieldErrors).map(([k, v]) => <li key={k}>{v}</li>)}
                </ul>
              </div>
            </div>
          )}
          {r.ready && !dirty && (
            <div className="alert alert-success" role="status">
              <CheckCircle2 className="icon" aria-hidden="true" />
              <span>All requirements are met. Submitting sends the request to {isDo ? "the Outlet Service Supervisor" : "your Team Lead"}.</span>
            </div>
          )}
          {insuranceKobo !== null && (
            <div className="alert alert-warn" role="note" data-testid="insurance-funding">
              <AlertTriangle className="icon" aria-hidden="true" />
              <span>
                <strong>Tell the customer to fund their AltBank account with {formatNaira(insuranceKobo)} for insurance.</strong> Takaful insurance is {insurancePct}% of the approved amount ({insurancePct}% of {formatNaira(amountKobo ?? 0)} requested = {formatNaira(insuranceKobo)}). The bank debits it from the customer&apos;s AltBank account after final approval, so ask them to credit the account now to avoid a delay at disbursement. If the approved amount is lower, the debit is lower. Do not collect it any other way.
              </span>
            </div>
          )}
          {dirty && <p className="small muted">You have unsaved changes; saving refreshes the checklist.</p>}
          <Buttons isCorrection={props.isCorrection} setIntent={setIntent} dirty={dirty} onAdvised={() => setInsuranceAdvised(true)} insurance={insuranceKobo !== null && amountKobo ? { kobo: insuranceKobo, pct: insurancePct, requestedKobo: amountKobo } : null} />
        </section>
      </form>
    </div>
  );
}

/**
 * Live affordability preview while the initiator fills the form. Display only: the saved preliminary assessment
 * (server-side, exact arithmetic, stored with its rules and formula) is the record.
 */
function LiveAffordability(p: {
  annualInflowKobo: number | null;
  incomeBasisKobo: number | null;
  otherIncomeKobo: number | null;
  depositKobo: number | null;
  fromAnnual: boolean;
  recognitionPercent: string;
  existingKobo: number;
  proposedKobo: number | null;
  requestedKobo: number | null;
  tenor: number | null;
  minTenor: number | null;
  ratePercent: string | null;
  rateConvention: string | null;
  dsrMax: string | null;
  capApplies: boolean;
  capMaxPercent: string | null;
  turnoverForCapKobo: number | null;
}) {
  const rec = Number(p.recognitionPercent) || 0;
  const baseInflow = p.fromAnnual ? (p.annualInflowKobo ? (p.annualInflowKobo * rec) / 100 / 12 : null) : p.incomeBasisKobo;
  // Income used for DSR = salary or turnover basis + other verified monthly income (as in the bank's DSR calculator).
  const monthlyInflow = baseInflow !== null ? baseInflow + (p.otherIncomeKobo ?? 0) : null;
  const net = p.requestedKobo !== null ? p.requestedKobo - (p.depositKobo ?? 0) : null;
  const max = p.dsrMax !== null ? Number(p.dsrMax) : null;
  const allowed = monthlyInflow !== null && max !== null ? (monthlyInflow * max) / 100 : null;
  const rate = p.ratePercent !== null ? Number(p.ratePercent) : null;
  const termsConfigured = rate !== null && Number.isFinite(rate) && p.rateConvention !== null && net !== null && net > 0 && p.tenor !== null && p.tenor > 0;
  const computedMonthly = termsConfigured
    ? (() => {
        if (p.rateConvention === "REDUCING_BALANCE") {
          // PMT(annual markup ÷ 12, tenor, net facility amount)
          const r = rate! / 100 / 12;
          return r === 0 ? net! / p.tenor! : (net! * r) / (1 - Math.pow(1 + r, -p.tenor!));
        }
        const profit =
          p.rateConvention === "FLAT_PER_ANNUM" ? net! * (rate! / 100) * (p.tenor! / 12) : p.rateConvention === "FLAT_PER_MONTH" ? net! * (rate! / 100) * p.tenor! : net! * (rate! / 100);
        return (net! + profit) / p.tenor!;
      })()
    : null;
  const totalRepayment = computedMonthly !== null && p.tenor ? computedMonthly * p.tenor : null;
  const monthlyObligation = computedMonthly ?? p.proposedKobo;
  const total = monthlyObligation !== null ? p.existingKobo + monthlyObligation : null;
  const dsr = total !== null && monthlyInflow ? (total / monthlyInflow) * 100 : null;
  const tenorShort = p.tenor !== null && p.minTenor !== null && p.tenor < p.minTenor;
  const capMax = p.capMaxPercent !== null ? Number(p.capMaxPercent) : null;
  const capPercent = p.capApplies && p.turnoverForCapKobo && p.requestedKobo ? (p.requestedKobo / p.turnoverForCapKobo) * 100 : null;
  const capIncomplete = p.capApplies && (capPercent === null || capMax === null);
  const capExceeded = p.capApplies && capPercent !== null && capMax !== null && capPercent > capMax;
  const status: "INCOMPLETE" | "WITHIN" | "EXCEEDS" = dsr === null || max === null || capIncomplete ? "INCOMPLETE" : dsr <= max && !tenorShort && !capExceeded ? "WITHIN" : "EXCEEDS";
  const label = {
    INCOMPLETE: capIncomplete ? "Enter the turnover for the principal cap" : "Incomplete assessment",
    WITHIN: "Within approved thresholds",
    EXCEEDS: capExceeded ? `Exceeds the principal-to-turnover cap${capMax !== null ? ` (${capMax}%)` : ""}` : tenorShort && dsr !== null && max !== null && dsr <= max ? "Below the minimum repayment period" : "Exceeds approved threshold",
  }[status];
  const rows: [string, string][] = [
    ...(p.fromAnnual
      ? ([
          ["Verified annual inflow", formatNaira(p.annualInflowKobo)],
          ["Inflow recognised", `${p.recognitionPercent}%`],
        ] as [string, string][])
      : []),
    ["Income used for DSR", monthlyInflow !== null ? `${formatNaira(Math.round(monthlyInflow))}${p.otherIncomeKobo ? " (incl. other verified income)" : ""}` : "—"],
    ["Existing monthly obligations", formatNaira(p.existingKobo)],
    ["Proposed facility amount", formatNaira(p.requestedKobo)],
    ...(p.depositKobo ? ([["Net facility amount after security deposit", formatNaira(net)]] as [string, string][]) : []),
    ["Tenor", p.tenor ? `${p.tenor} months${p.minTenor ? ` (minimum ${p.minTenor})` : ""}` : "—"],
    ["Pricing", p.ratePercent ? `${p.ratePercent}%` : "Not configured"],
    ...(totalRepayment !== null && net !== null
      ? ([
          ["Total markup over tenor", formatNaira(Math.round(totalRepayment - net))],
          ["Total facility repayment", formatNaira(Math.round(totalRepayment))],
        ] as [string, string][])
      : []),
    ["Proposed monthly repayment", monthlyObligation !== null ? `${formatNaira(Math.round(monthlyObligation))}${computedMonthly !== null ? " (from terms)" : " (estimate)"}` : "—"],
    ["Allowable monthly obligations", allowed !== null ? `${formatNaira(Math.round(allowed))} (${p.dsrMax}% of inflow)` : "—"],
    ...(p.capApplies ? ([["Principal-to-turnover", capPercent !== null ? `${capPercent.toFixed(2)}%${capMax !== null ? ` (maximum ${capMax}%)` : ""}` : "Enter the turnover for the cap"]] as [string, string][]) : []),
  ];
  return (
    <div className={`dsr-box ${status === "WITHIN" ? "pass" : status === "EXCEEDS" ? "fail" : "blocked"}`} role="status" aria-live="polite">
      <div className="dsr-figure">
        <span className="small muted">Affordability (live preview)</span>
        <strong className="tnum">{dsr !== null ? `${dsr.toFixed(2)}%` : "—"}</strong>
        <span className="small">
          {label}
          {max !== null ? ` · threshold ${p.dsrMax}%` : " · threshold not configured"}
        </span>
      </div>
      <dl className="dsr-lines small">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className="tnum">{v}</dd>
          </div>
        ))}
      </dl>
      {status !== "INCOMPLETE" && (
        <p className="small" style={{ margin: 0 }}>
          <strong>{status === "WITHIN" ? "Proceed to Submit for Review" : capExceeded ? "Action Required: reduce the amount within the principal-to-turnover cap, then reassess." : "Action Required: Increase security deposit or extend tenor, then reassess DSR."}</strong>
        </p>
      )}
      <p className="small muted" style={{ margin: 0 }}>
        DSR = (existing obligations + proposed repayment) ÷ income used for DSR. The saved assessment is calculated on the server with exact figures and kept with the request.
      </p>
    </div>
  );
}
