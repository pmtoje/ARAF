/**
 * Approval workflow definitions (managed by Super Admins, versioned, pinned on each request at submission).
 *
 * Version 2 (Dec 2026): every approval stage is configurable. For each product a definition holds one or more
 * routes (standard, CX and Non-DBC for retail; standard and Non-DBC for WakeelBoost; one for Altphones). A route
 * is an ordered list of stage cards; any card may be added, removed or moved, with an optional amount condition.
 * Only a Super Admin can publish a change, and a request keeps the version in force when it was submitted.
 *
 * Fixed by nature, not by policy:
 *  - a stage only applies to the requests it can serve (the Outlet Service Supervisor reviews Delight Officer
 *    requests, the Merchant Officer Head reviews the Merchant Officer line, the BPM reviews Smile Associate sales);
 *  - nobody approves their own request: a stage whose approver role is the originator's role passes to the next
 *    approver on the route (recorded as a routing rule);
 *  - credit stages need credit routes (amount bands) covering every amount, so a request can always be routed.
 * Credit authority limits are shown as warnings and recorded with the published version; they do not block it.
 *
 * Definitions stored in version 1 (business reviews only, fixed credit and approval tail) are converted on read
 * into the identical version 2 route, so requests already submitted keep exactly the route they had.
 *
 * This module is pure (no database) so the editor, the simulation and live routing all use the same logic.
 */

export type Family = "WAKEELBOOST" | "RETAIL" | "ALTPHONES";
export type RetailPolicy = "STANDARD" | "RETAIL_CX_V1";
export type ApprovalStage =
  | "OSS_REVIEW"
  | "MO_HEAD_REVIEW"
  | "BUSINESS_ENDORSEMENT"
  | "TEAM_LEAD_REVIEW"
  | "HRS_REVIEW"
  | "HEAD_OF_UNIT_APPROVAL"
  | "CX_CREDIT_REVIEW"
  | "FIRST_CREDIT_REVIEW"
  | "SECOND_CREDIT_REVIEW"
  | "UNIT_HEAD_REVIEW"
  | "DIVISIONAL_HEAD_REVIEW"
  | "ALT_BPM"
  | "ALT_PM"
  | "ALT_UH";
export type RouteKey = "standard" | "cx" | "nonDbc";

export interface RouteStage {
  stage: ApprovalStage;
  /** Applies only when the requested amount is within these bounds (kobo, inclusive); null = no bound. */
  minKobo: number | null;
  maxKobo: number | null;
  /** Head of Unit only: apply when the product configuration requires a distinct Head of Unit stage. */
  followProductConfig?: boolean;
}

/** Version 1 shape, kept for reading stored definitions. */
export type BusinessStageType = "TEAM_LEAD_REVIEW" | "HRS_REVIEW" | "HEAD_OF_UNIT_APPROVAL";
export interface BusinessStage {
  stage: BusinessStageType;
  minKobo: number | null;
  maxKobo: number | null;
  followProductConfig?: boolean;
}

export interface CreditBand {
  minKobo: number;
  maxKobo: number;
  firstReviewRoles: string[];
  secondReviewRoles: string[];
}

export interface WorkflowDefinition {
  schema: 2;
  family: Family;
  routes: Partial<Record<RouteKey, RouteStage[]>>;
  /** Amount bands for the first and second credit review stages (roles by amount). */
  creditBands?: CreditBand[];
}

export const WORKFLOW_PRODUCTS: readonly { code: string; name: string; family: Family }[] = [
  { code: "WAKEELBOOST", name: "WakeelBoost", family: "WAKEELBOOST" },
  { code: "VENDOR_FINANCING", name: "Vendor Financing", family: "RETAIL" },
  { code: "ALT_DRIVE", name: "AltDrive", family: "RETAIL" },
  { code: "ALT_POWER", name: "AltPower", family: "RETAIL" },
  { code: "ALTPHONES", name: "Altphones", family: "ALTPHONES" },
];
export const workflowProduct = (code: string) => WORKFLOW_PRODUCTS.find((p) => p.code === code) ?? null;

/** Audit reference shown to the administrator after publication. */
export const auditReference = (productCode: string, version: number, id: string) => `WF-${productCode}-v${version}-${id.slice(0, 8).toUpperCase()}`;

export const MIN_KOBO = 100; // ₦1.00
export const MAX_KOBO = 5_000_000_000; // ₦50,000,000.00

export const STAGE_NAMES: Record<string, string> = {
  OSS_REVIEW: "Outlet Service Supervisor review",
  TEAM_LEAD_REVIEW: "Team Lead review",
  HRS_REVIEW: "Head of Retail Sales review",
  HEAD_OF_UNIT_APPROVAL: "Head of Unit approval",
  BUSINESS_ENDORSEMENT: "Business endorsement",
  MO_HEAD_REVIEW: "Merchant Officer Head review",
  FIRST_CREDIT_REVIEW: "First credit review",
  CX_CREDIT_REVIEW: "CX credit review",
  SECOND_CREDIT_REVIEW: "Second credit review (concurrence)",
  UNIT_HEAD_REVIEW: "Unit Head approval",
  DIVISIONAL_HEAD_REVIEW: "Divisional Head approval",
  ALT_BPM: "Business Performance Manager review",
  ALT_PM: "Product Manager review",
  ALT_UH: "Unit Head approval",
};

export const ROLE_NAMES: Record<string, string> = {
  TEAM_LEAD: "Team Lead",
  HEAD_OF_RETAIL_SALES: "Head of Retail Sales",
  HEAD_OF_UNIT: "Head of Unit",
  OUTLET_SERVICE_SUPERVISOR: "Outlet Service Supervisor",
  CREDIT_OFFICER_1: "Credit Officer 1",
  CREDIT_OFFICER_2: "Credit Officer 2",
  CREDIT_OFFICER_3: "Credit Officer 3",
  CREDIT_LEAD_1: "Credit Lead 1",
  CREDIT_LEAD_2: "Credit Lead 2",
  CX_CREDIT_REVIEWER: "CX Credit Reviewer",
  UNIT_HEAD: "Unit Head",
  DIVISIONAL_HEAD: "Divisional Head",
  RBE: "Regional Business Executive",
  MERCHANT_OFFICER_LEAD: "Merchant Officer Lead",
  MERCHANT_OFFICER_HEAD: "Merchant Officer Head",
  CX_GROUP_HEAD: "Group Head, Customer Experience",
  ANM_LEAD_NORTH: "ANM Lead (North)",
  ANM_LEAD_SOUTH: "ANM Lead (South)",
  BUSINESS_PERFORMANCE_MANAGER: "Business Performance Manager",
  ALTPHONES_PRODUCT_MANAGER: "Altphones Product Manager",
  ALTPOWER_PRODUCT_MANAGER: "Product Manager (Altpower)",
};

/** Routes each product family has, in editor order. */
export const ROUTES: Record<Family, { key: RouteKey; label: string; help: string }[]> = {
  RETAIL: [
    { key: "standard", label: "Standard route", help: "Requests whose product configuration uses the standard approval policy." },
    { key: "cx", label: "CX route", help: "Requests whose product configuration uses the CX approval policy." },
    { key: "nonDbc", label: "Non-DBC route", help: "Requests from Relationship Managers classified Non-DBC." },
  ],
  WAKEELBOOST: [
    { key: "standard", label: "Approval route", help: "Every WakeelBoost request, except those from Non-DBC Relationship Managers." },
    { key: "nonDbc", label: "Non-DBC route", help: "Requests from Relationship Managers classified Non-DBC." },
  ],
  ALTPHONES: [{ key: "standard", label: "Approval route", help: "Every Altphones sale on credit." }],
};

/** The stages each family can use. */
export const STAGES_BY_FAMILY: Record<Family, ApprovalStage[]> = {
  RETAIL: ["OSS_REVIEW", "MO_HEAD_REVIEW", "BUSINESS_ENDORSEMENT", "TEAM_LEAD_REVIEW", "HRS_REVIEW", "HEAD_OF_UNIT_APPROVAL", "CX_CREDIT_REVIEW", "FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"],
  WAKEELBOOST: ["BUSINESS_ENDORSEMENT", "MO_HEAD_REVIEW", "CX_CREDIT_REVIEW", "FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"],
  ALTPHONES: ["ALT_BPM", "ALT_PM", "ALT_UH"],
};

/** Who approves each stage (credit stages: by credit route). */
export const STAGE_APPROVER: Record<ApprovalStage, string[]> = {
  OSS_REVIEW: ["OUTLET_SERVICE_SUPERVISOR"],
  MO_HEAD_REVIEW: ["MERCHANT_OFFICER_HEAD"],
  BUSINESS_ENDORSEMENT: ["RBE", "MERCHANT_OFFICER_LEAD", "ANM_LEAD_NORTH", "ANM_LEAD_SOUTH"],
  TEAM_LEAD_REVIEW: ["TEAM_LEAD"],
  HRS_REVIEW: ["HEAD_OF_RETAIL_SALES"],
  HEAD_OF_UNIT_APPROVAL: ["HEAD_OF_UNIT"],
  CX_CREDIT_REVIEW: ["CX_CREDIT_REVIEWER"],
  FIRST_CREDIT_REVIEW: [],
  SECOND_CREDIT_REVIEW: [],
  UNIT_HEAD_REVIEW: ["UNIT_HEAD"],
  DIVISIONAL_HEAD_REVIEW: ["DIVISIONAL_HEAD"],
  ALT_BPM: ["BUSINESS_PERFORMANCE_MANAGER"],
  ALT_PM: ["ALTPHONES_PRODUCT_MANAGER"],
  ALT_UH: ["UNIT_HEAD"],
};

/** Which requests a stage can serve (shown on its card). */
export const STAGE_SCOPE: Partial<Record<ApprovalStage, string>> = {
  OSS_REVIEW: "Requests started by a Delight Officer",
  MO_HEAD_REVIEW: "Requests from Merchant Officers and Merchant Officer Leads",
  BUSINESS_ENDORSEMENT: "RM requests: the selected RBE · Merchant Officer requests: their Lead · ANM requests: the zone's ANM Lead",
  ALT_BPM: "Smile Associate sales: the BPM mapped to the location",
};

/** A stage's name on a route (on the CX route the first credit review is the independent CX credit review). */
export function stageName(stage: string, route?: RouteKey): string {
  if (route === "cx" && stage === "FIRST_CREDIT_REVIEW") return "CX credit review (independent)";
  return STAGE_NAMES[stage] ?? stage;
}

/** The authorised approver role for each version 1 business-review stage. */
export const BUSINESS_STAGE_ROLE: Record<BusinessStageType, string> = { TEAM_LEAD_REVIEW: "TEAM_LEAD", HRS_REVIEW: "HEAD_OF_RETAIL_SALES", HEAD_OF_UNIT_APPROVAL: "HEAD_OF_UNIT" };
export const BUSINESS_STAGE_TYPES = Object.keys(BUSINESS_STAGE_ROLE) as BusinessStageType[];

/**
 * Existing delegated credit authority (highest amount, kobo) for each role at each review level. Assigning a role
 * above its authority is allowed but shown as a warning (recorded with the published version).
 */
export const CREDIT_AUTHORITY: { first: Record<string, number>; second: Record<string, number> } = {
  first: { CREDIT_OFFICER_1: 500_000_000, CREDIT_OFFICER_2: 2_000_000_000, CREDIT_OFFICER_3: 5_000_000_000 },
  second: { CREDIT_OFFICER_2: 500_000_000, CREDIT_OFFICER_3: 2_000_000_000, CREDIT_LEAD_1: 5_000_000_000, CREDIT_LEAD_2: 5_000_000_000 },
};

/** The credit routing table in force before configurable workflows (version 1 of every product). */
export const DEFAULT_CREDIT_BANDS: CreditBand[] = [
  { minKobo: 100, maxKobo: 500_000_000, firstReviewRoles: ["CREDIT_OFFICER_1"], secondReviewRoles: ["CREDIT_OFFICER_2", "CREDIT_OFFICER_3"] },
  { minKobo: 500_000_001, maxKobo: 2_000_000_000, firstReviewRoles: ["CREDIT_OFFICER_2"], secondReviewRoles: ["CREDIT_LEAD_1", "CREDIT_LEAD_2", "CREDIT_OFFICER_3"] },
  { minKobo: 2_000_000_001, maxKobo: 5_000_000_000, firstReviewRoles: ["CREDIT_OFFICER_3"], secondReviewRoles: ["CREDIT_LEAD_1", "CREDIT_LEAD_2"] },
];

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const card = (stage: ApprovalStage, extra: Partial<RouteStage> = {}): RouteStage => ({ stage, minKobo: null, maxKobo: null, ...extra });
const TAIL_STANDARD: ApprovalStage[] = ["FIRST_CREDIT_REVIEW", "SECOND_CREDIT_REVIEW", "UNIT_HEAD_REVIEW", "DIVISIONAL_HEAD_REVIEW"];
const NON_DBC: ApprovalStage[] = ["BUSINESS_ENDORSEMENT", "CX_CREDIT_REVIEW", ...TAIL_STANDARD];

/** Version 1 for each product: exactly the routing in force before workflows became configurable. */
export function defaultDefinition(family: Family): WorkflowDefinition {
  if (family === "ALTPHONES") return { schema: 2, family, routes: { standard: [card("ALT_BPM"), card("ALT_PM"), card("ALT_UH")] } };
  if (family === "WAKEELBOOST")
    return {
      schema: 2,
      family,
      routes: { standard: [card("BUSINESS_ENDORSEMENT"), card("MO_HEAD_REVIEW"), ...TAIL_STANDARD.map((s) => card(s))], nonDbc: NON_DBC.map((s) => card(s)) },
      creditBands: clone(DEFAULT_CREDIT_BANDS),
    };
  return fromV1Retail([card("TEAM_LEAD_REVIEW"), card("HRS_REVIEW"), card("HEAD_OF_UNIT_APPROVAL", { followProductConfig: true })], [card("TEAM_LEAD_REVIEW")], clone(DEFAULT_CREDIT_BANDS));
}

function fromV1Retail(standard: RouteStage[], cx: RouteStage[], bands: CreditBand[], unitHeadFirst = false): WorkflowDefinition {
  return {
    schema: 2,
    family: "RETAIL",
    routes: {
      standard: [card("OSS_REVIEW"), card("MO_HEAD_REVIEW"), ...standard, ...TAIL_STANDARD.map((s) => card(s))],
      cx: unitHeadFirst
        ? [card("MO_HEAD_REVIEW"), ...cx, card("UNIT_HEAD_REVIEW"), card("FIRST_CREDIT_REVIEW"), card("DIVISIONAL_HEAD_REVIEW")]
        : [card("MO_HEAD_REVIEW"), ...cx, card("FIRST_CREDIT_REVIEW"), card("UNIT_HEAD_REVIEW"), card("DIVISIONAL_HEAD_REVIEW")],
      nonDbc: NON_DBC.map((s) => card(s)),
    },
    creditBands: bands,
  };
}

/**
 * The first stored version for a product (Dec 2026 bank process flow): on the CX route the Unit Head approves before
 * the CX reviewer (Team Lead → Unit Head → CX reviewer → Divisional Head). `defaultDefinition` stays the routing in
 * force before configurable workflows, because requests submitted then are still routed by it.
 */
export function initialDefinition(family: Family): WorkflowDefinition {
  if (family !== "RETAIL") return defaultDefinition(family);
  return fromV1Retail([card("TEAM_LEAD_REVIEW"), card("HRS_REVIEW"), card("HEAD_OF_UNIT_APPROVAL", { followProductConfig: true })], [card("TEAM_LEAD_REVIEW")], clone(DEFAULT_CREDIT_BANDS), true);
}

/** Any stored definition (version 1 or 2) as version 2. Version 1 converts to the identical route. */
export function normalizeDefinition(raw: unknown, family: Family): WorkflowDefinition {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.schema === 2) return raw as WorkflowDefinition;
  const v1 = r as { standard?: { businessStages: BusinessStage[] }; cx?: { businessStages: BusinessStage[] }; creditBands?: CreditBand[] };
  const d = defaultDefinition(family);
  if (family === "RETAIL") return fromV1Retail(clone(v1.standard?.businessStages ?? []) as RouteStage[], clone(v1.cx?.businessStages ?? []) as RouteStage[], clone(v1.creditBands ?? DEFAULT_CREDIT_BANDS));
  if (family === "WAKEELBOOST") d.creditBands = clone(v1.creditBands ?? DEFAULT_CREDIT_BANDS);
  return d;
}

// ------------------------------------------------------------------ formatting

export function naira(kobo: number): string {
  const n = kobo / 100;
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
}
const roleList = (r: string[]) => r.map((x) => ROLE_NAMES[x] ?? x).join(" / ");
export const bandLabel = (b: CreditBand, i: number) => `Route ${i + 1} (${naira(b.minKobo)} – ${naira(b.maxKobo)}): ${roleList(b.firstReviewRoles)} → ${roleList(b.secondReviewRoles)}`;
export function conditionLabel(s: { minKobo: number | null; maxKobo: number | null }): string | null {
  if (s.minKobo === null && s.maxKobo === null) return null;
  if (s.minKobo !== null && s.maxKobo !== null) return `${naira(s.minKobo)} – ${naira(s.maxKobo)}`;
  return s.minKobo !== null ? `from ${naira(s.minKobo)}` : `up to ${naira(s.maxKobo!)}`;
}

// ------------------------------------------------------------------ routing (used by live requests and the simulation)

export interface RouteInput {
  amountKobo: number;
  initiatorRole: string;
  /** Retail: approval policy from the product configuration in force. */
  policy?: RetailPolicy;
  /** Product configuration requires a distinct Head of Unit stage. */
  headOfUnitDistinct?: boolean;
  /** Relationship Managers: DBC or Non-DBC classification (null: not yet classified). */
  segment?: "DBC" | "NON_DBC" | null;
  /** Altphones: DO (Delight Officer) or SA (Smile Associate). */
  channel?: "DO" | "SA";
}
export type SimulationInput = RouteInput;

/** Why a stage on the route was passed over for this request (recorded on the request). */
export type SkipRule = "TL_ORIGINATOR_CERTIFICATION" | "UH_ORIGINATOR_CERTIFICATION" | "UH_ORIGINATOR_UNIT_HEAD_STAGE" | "OWN_REQUEST";

export interface ResolvedRoute {
  key: RouteKey;
  /** Stages this request goes through, in order. */
  stages: ApprovalStage[];
  /** Every stage on the route, in order (for positioning a request whose stage is not in `stages`). */
  all: ApprovalStage[];
  skipped: { stage: ApprovalStage; rule: SkipRule }[];
}

const inBounds = (s: { minKobo: number | null; maxKobo: number | null }, amount: number) => (s.minKobo === null || amount >= s.minKobo) && (s.maxKobo === null || amount <= s.maxKobo);
const MO_LINE = ["MERCHANT_OFFICER", "MERCHANT_OFFICER_LEAD", "MERCHANT_OFFICER_HEAD"];

export function routeKeyFor(def: WorkflowDefinition, i: RouteInput): RouteKey {
  if (def.family !== "ALTPHONES" && i.segment === "NON_DBC" && i.initiatorRole === "RM" && def.routes.nonDbc) return "nonDbc";
  if (def.family === "RETAIL" && i.policy === "RETAIL_CX_V1" && def.routes.cx) return "cx";
  return "standard";
}

/** The approval route a request follows under a definition. */
export function routeFor(def: WorkflowDefinition, i: RouteInput): ResolvedRoute {
  const key = routeKeyFor(def, i);
  const list = def.routes[key] ?? [];
  const stages: ApprovalStage[] = [];
  const skipped: ResolvedRoute["skipped"] = [];
  const moLeadOrHead = i.initiatorRole === "MERCHANT_OFFICER_LEAD" || i.initiatorRole === "MERCHANT_OFFICER_HEAD";
  for (const s of list) {
    // Stages that do not serve this request.
    if (!inBounds(s, i.amountKobo)) continue;
    if (s.stage === "HEAD_OF_UNIT_APPROVAL" && s.followProductConfig && !i.headOfUnitDistinct) continue;
    if (s.stage === "OSS_REVIEW" && i.initiatorRole !== "DELIGHT_OFFICER") continue;
    if (s.stage === "MO_HEAD_REVIEW" && !MO_LINE.includes(i.initiatorRole)) continue;
    if (s.stage === "ALT_BPM" && i.channel !== "SA") continue;
    // The Merchant Officer line (Lead or Head originating) is reviewed in that line, not by RM-line business reviewers.
    if (moLeadOrHead && ["OSS_REVIEW", "TEAM_LEAD_REVIEW", "HRS_REVIEW", "HEAD_OF_UNIT_APPROVAL", "BUSINESS_ENDORSEMENT"].includes(s.stage)) continue;
    // Nobody approves their own request: the stage passes to the next approver on the route.
    const approver = STAGE_APPROVER[s.stage];
    if (approver.length === 1 && approver[0] === i.initiatorRole) {
      skipped.push({ stage: s.stage, rule: s.stage === "TEAM_LEAD_REVIEW" ? "TL_ORIGINATOR_CERTIFICATION" : s.stage === "UNIT_HEAD_REVIEW" ? "UH_ORIGINATOR_UNIT_HEAD_STAGE" : "OWN_REQUEST" });
      continue;
    }
    // CX policy: Team Lead certification of a Unit Head's own request is not independent.
    if (key === "cx" && s.stage === "TEAM_LEAD_REVIEW" && i.initiatorRole === "UNIT_HEAD") {
      skipped.push({ stage: s.stage, rule: "UH_ORIGINATOR_CERTIFICATION" });
      continue;
    }
    stages.push(s.stage);
  }
  return { key, stages, all: list.map((s) => s.stage), skipped };
}

/** The stage after `current` on the resolved route (null = approvals complete). */
export function nextStage(r: ResolvedRoute, current: string | null): ApprovalStage | null {
  if (current === null) return r.stages[0] ?? null;
  const i = r.stages.indexOf(current as ApprovalStage);
  if (i >= 0) return r.stages[i + 1] ?? null;
  // A stage not on this request's route (e.g. a request returned and resubmitted): continue after its position.
  const pos = r.all.indexOf(current as ApprovalStage);
  if (pos < 0) return null;
  return r.stages.find((s) => r.all.indexOf(s) > pos) ?? null;
}

export interface Band extends CreditBand {
  route: number;
  label: string;
}

export function bandFor(def: WorkflowDefinition, amountKobo: number): Band | null {
  const bands = def.creditBands ?? DEFAULT_CREDIT_BANDS;
  const i = bands.findIndex((b) => amountKobo >= b.minKobo && amountKobo <= b.maxKobo);
  return i < 0 ? null : { ...bands[i], route: i + 1, label: bandLabel(bands[i], i) };
}

export function bandByRoute(def: WorkflowDefinition, route: number | null): Band | null {
  const bands = def.creditBands ?? DEFAULT_CREDIT_BANDS;
  if (!route || route < 1 || route > bands.length) return null;
  return { ...bands[route - 1], route, label: bandLabel(bands[route - 1], route - 1) };
}

export interface PlannedStage {
  stage: string;
  name: string;
  roles: string[];
  note?: string;
}

const SKIP_NOTE: Record<SkipRule, string> = {
  TL_ORIGINATOR_CERTIFICATION: "Team Lead review is skipped: the originator is a Team Lead and cannot review their own request.",
  UH_ORIGINATOR_CERTIFICATION: "Team Lead certification is skipped: certifying a Unit Head's own request is not independent.",
  UH_ORIGINATOR_UNIT_HEAD_STAGE: "Unit Head approval is skipped: the originator is a Unit Head, so the request moves to the next approver.",
  OWN_REQUEST: "A stage is skipped: its approver role is the originator's, and nobody approves their own request.",
};

/** The expected approval route. Live routing uses the same functions, so this is what a submission would do. */
export function planRoute(def: WorkflowDefinition, i: SimulationInput): { stages: PlannedStage[]; errors: string[] } {
  const errors: string[] = [];
  const out: PlannedStage[] = [];
  const r = routeFor(def, i);
  for (const s of r.skipped) out.push({ stage: "NOTE", name: "Routing rule", roles: [], note: SKIP_NOTE[s.rule] });
  const nonDbc = r.key === "nonDbc";
  for (const s of r.stages) {
    if (s === "FIRST_CREDIT_REVIEW" || s === "SECOND_CREDIT_REVIEW") {
      if (r.key === "cx" && s === "FIRST_CREDIT_REVIEW") {
        out.push({ stage: s, name: STAGE_NAMES.CX_CREDIT_REVIEW, roles: ["CX_CREDIT_REVIEWER"], note: "Not routed by amount" });
        continue;
      }
      const b = bandFor(def, i.amountKobo);
      if (!b) {
        errors.push(`No credit route covers ${naira(i.amountKobo)}. The request could not be routed.`);
        break;
      }
      out.push(
        s === "FIRST_CREDIT_REVIEW"
          ? { stage: s, name: STAGE_NAMES.FIRST_CREDIT_REVIEW, roles: b.firstReviewRoles, note: `Route ${b.route} (${naira(b.minKobo)} – ${naira(b.maxKobo)})` }
          : { stage: s, name: STAGE_NAMES.SECOND_CREDIT_REVIEW, roles: b.secondReviewRoles, note: "Assigned at random among the eligible roles; never the first reviewer" },
      );
      continue;
    }
    if (s === "BUSINESS_ENDORSEMENT") {
      const roles = i.initiatorRole === "MERCHANT_OFFICER" ? ["MERCHANT_OFFICER_LEAD"] : i.initiatorRole === "ANM" ? ["ANM_LEAD_NORTH", "ANM_LEAD_SOUTH"] : ["RBE"];
      out.push({
        stage: s,
        name: nonDbc ? "Regional Business Executive approval" : STAGE_NAMES.BUSINESS_ENDORSEMENT,
        roles,
        note: nonDbc ? "The RM's assigned RBE" : i.initiatorRole === "ANM" ? "The ANM Lead for the request's zone" : i.initiatorRole === "MERCHANT_OFFICER" ? "The officer's Merchant Officer Lead" : undefined,
      });
      continue;
    }
    if (s === "UNIT_HEAD_REVIEW") {
      out.push({
        stage: s,
        name: nonDbc ? "E-commerce Unit Head approval" : STAGE_NAMES.UNIT_HEAD_REVIEW,
        roles: ["UNIT_HEAD"],
        note: nonDbc ? "The configured E-commerce Unit Head" : i.segment === "DBC" && i.initiatorRole === "RM" ? "The DBC Unit Head for the RM's region" : undefined,
      });
      continue;
    }
    out.push({
      stage: s,
      name: STAGE_NAMES[s],
      roles: STAGE_APPROVER[s],
      note: s === "ALT_BPM" ? "The BPM mapped to the sale's location" : s === "MO_HEAD_REVIEW" ? "The Lead's Merchant Officer Head" : undefined,
    });
  }
  if (!r.stages.length) out.push({ stage: "NOTE", name: "No approval stages", roles: [], note: "This request goes straight to offer preparation." });
  return { stages: out, errors };
}

// ------------------------------------------------------------------ validation

const isInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n);
const usesCreditBands = (def: WorkflowDefinition) => {
  let first = false;
  let second = false;
  for (const [key, list] of Object.entries(def.routes) as [RouteKey, RouteStage[]][]) {
    for (const s of list ?? []) {
      if (s.stage === "FIRST_CREDIT_REVIEW" && key !== "cx") first = true;
      if (s.stage === "SECOND_CREDIT_REVIEW") second = true;
    }
  }
  return { first, second };
};

/**
 * Problems that make a definition unusable (publication refused). Only what would stop requests being routed:
 * unknown stages, a stage twice on a route, invalid amounts, and credit routes that leave an amount unrouted.
 */
export function validateDefinition(def: WorkflowDefinition, family: Family): string[] {
  const e: string[] = [];
  if (!def || def.schema !== 2 || def.family !== family || !def.routes || typeof def.routes !== "object") return ["The workflow does not belong to this product."];
  const allowedKeys = ROUTES[family].map((r) => r.key);
  for (const key of Object.keys(def.routes) as RouteKey[]) {
    const label = ROUTES[family].find((r) => r.key === key)?.label ?? key;
    if (!allowedKeys.includes(key)) {
      e.push(`${label}: this product has no such route.`);
      continue;
    }
    const seen = new Set<string>();
    for (const s of def.routes[key] ?? []) {
      const n = stageName(s.stage, key);
      if (!STAGES_BY_FAMILY[family].includes(s.stage)) e.push(`${label}: ${n} is not available for this product.`);
      if (seen.has(s.stage)) e.push(`${label}: ${n} appears twice, which would send the request back to the same approver.`);
      seen.add(s.stage);
      if ((s.minKobo !== null && !isInt(s.minKobo)) || (s.maxKobo !== null && !isInt(s.maxKobo))) e.push(`${label}: ${n} has an invalid amount condition.`);
      else if (s.minKobo !== null && s.maxKobo !== null && s.minKobo > s.maxKobo) e.push(`${label}: ${n} condition: the lower amount is above the upper amount.`);
      if (s.followProductConfig && s.stage !== "HEAD_OF_UNIT_APPROVAL") e.push(`${label}: only the Head of Unit stage can follow the product configuration.`);
    }
  }
  const use = usesCreditBands(def);
  if (use.first || use.second) {
    const bands = def.creditBands ?? [];
    if (!bands.length) e.push("Add at least one credit route: the credit review stages need roles by amount.");
    if (bands.length > 8) e.push("Use at most 8 credit routes.");
    bands.forEach((b, i) => {
      const n = `Credit route ${i + 1}`;
      if (!isInt(b.minKobo) || !isInt(b.maxKobo) || b.minKobo > b.maxKobo) e.push(`${n}: the lower limit must not be above the upper limit.`);
      if (use.first && !b.firstReviewRoles.length) e.push(`${n}: choose at least one first credit reviewer role.`);
      if (use.second && !b.secondReviewRoles.length) e.push(`${n}: choose at least one concurring reviewer role.`);
      for (const r of b.firstReviewRoles) if (CREDIT_AUTHORITY.first[r] === undefined) e.push(`${n}: ${ROLE_NAMES[r] ?? r} is not a credit reviewer role.`);
      for (const r of b.secondReviewRoles) if (CREDIT_AUTHORITY.second[r] === undefined) e.push(`${n}: ${ROLE_NAMES[r] ?? r} is not a concurring reviewer role.`);
      if (new Set(b.firstReviewRoles).size !== b.firstReviewRoles.length || new Set(b.secondReviewRoles).size !== b.secondReviewRoles.length) e.push(`${n}: a role is listed twice.`);
    });
    const sorted = [...bands].filter((b) => isInt(b.minKobo) && isInt(b.maxKobo)).sort((a, b) => a.minKobo - b.minKobo);
    if (sorted.length && sorted[0].minKobo !== MIN_KOBO) e.push(`Credit routes must start at ${naira(MIN_KOBO)}: amounts below ${naira(sorted[0].minKobo)} would have no credit reviewer.`);
    if (sorted.length && sorted[sorted.length - 1].maxKobo !== MAX_KOBO) e.push(`Credit routes must end at ${naira(MAX_KOBO)}: amounts above ${naira(sorted[sorted.length - 1].maxKobo)} would have no credit reviewer.`);
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1];
      const b = sorted[i];
      if (b.minKobo <= a.maxKobo) e.push(`Credit routes overlap between ${naira(b.minKobo)} and ${naira(Math.min(a.maxKobo, b.maxKobo))}.`);
      else if (b.minKobo > a.maxKobo + 1) e.push(`No credit route covers ${naira(a.maxKobo + 1)} – ${naira(b.minKobo - 1)}.`);
    }
    if (bands.some((b, i) => i > 0 && b.minKobo < bands[i - 1].minKobo)) e.push("List the credit routes from the lowest amount to the highest.");
  }
  return e;
}

/** Things the Super Admin should know before publishing. They never block publication and are recorded with it. */
export function definitionWarnings(def: WorkflowDefinition, family: Family): string[] {
  const w: string[] = [];
  if (!def?.routes) return w;
  for (const { key, label } of ROUTES[family]) {
    const list = def.routes[key] ?? [];
    if (!list.length) {
      w.push(`${label}: no approval stages. Requests on this route go straight to offer preparation without any approval.`);
      continue;
    }
    if (family === "ALTPHONES") continue;
    const credit = list.some((s) => s.stage === "FIRST_CREDIT_REVIEW" || s.stage === "SECOND_CREDIT_REVIEW" || s.stage === "CX_CREDIT_REVIEW");
    if (!credit)
      w.push(
        family === "WAKEELBOOST"
          ? `${label}: no credit review. The WakeelBoost offer needs the credit officer's pricing calculation, so it cannot be produced for these requests.`
          : `${label}: no credit review. The offer and the disbursement check use the terms the RM submitted.`,
      );
    if (list.some((s) => s.stage === "SECOND_CREDIT_REVIEW") && !list.some((s) => s.stage === "FIRST_CREDIT_REVIEW"))
      w.push(`${label}: a concurring credit review without a first credit review. Nobody records the credit assessment on this route.`);
  }
  (def.creditBands ?? []).forEach((b, i) => {
    const n = `Credit route ${i + 1}`;
    for (const r of b.firstReviewRoles) {
      const auth = CREDIT_AUTHORITY.first[r];
      if (auth !== undefined && auth < b.maxKobo) w.push(`${n}: ${ROLE_NAMES[r]} has first-review authority only up to ${naira(auth)}, below this route's ${naira(b.maxKobo)}.`);
    }
    for (const r of b.secondReviewRoles) {
      const auth = CREDIT_AUTHORITY.second[r];
      if (auth !== undefined && auth < b.maxKobo) w.push(`${n}: ${ROLE_NAMES[r]} has concurrence authority only up to ${naira(auth)}, below this route's ${naira(b.maxKobo)}.`);
    }
    const both = b.firstReviewRoles.filter((r) => b.secondReviewRoles.includes(r));
    if (both.length) w.push(`${n}: ${both.map((r) => ROLE_NAMES[r] ?? r).join(", ")} can be both first reviewer and concurring reviewer (never the same person on one request).`);
  });
  return w;
}

// ------------------------------------------------------------------ comparison

export interface Change {
  kind: "ADDED" | "REMOVED" | "MOVED" | "CONDITION" | "THRESHOLD" | "APPROVER" | "ROUTE_ADDED" | "ROUTE_REMOVED";
  text: string;
}

export function diffDefinitions(a: WorkflowDefinition, b: WorkflowDefinition): Change[] {
  const out: Change[] = [];
  for (const { key, label } of ROUTES[b.family]) {
    const x = a.routes?.[key] ?? [];
    const y = b.routes?.[key] ?? [];
    const xs = x.map((s) => s.stage);
    const ys = y.map((s) => s.stage);
    for (const s of y) if (!xs.includes(s.stage)) out.push({ kind: "ADDED", text: `${label}: ${stageName(s.stage, key)} added${conditionLabel(s) ? ` (${conditionLabel(s)})` : ""}.` });
    for (const s of x) if (!ys.includes(s.stage)) out.push({ kind: "REMOVED", text: `${label}: ${stageName(s.stage, key)} removed.` });
    const common = xs.filter((s) => ys.includes(s));
    const order = ys.filter((s) => xs.includes(s));
    if (common.join() !== order.join()) out.push({ kind: "MOVED", text: `${label}: stages reordered to ${order.map((s) => stageName(s, key)).join(" → ")}.` });
    for (const s of y) {
      const p = x.find((q) => q.stage === s.stage);
      if (!p) continue;
      if (p.minKobo !== s.minKobo || p.maxKobo !== s.maxKobo) out.push({ kind: "CONDITION", text: `${label}: ${stageName(s.stage, key)} condition ${conditionLabel(p) ?? "all amounts"} → ${conditionLabel(s) ?? "all amounts"}.` });
      if (!!p.followProductConfig !== !!s.followProductConfig) out.push({ kind: "CONDITION", text: `${label}: ${stageName(s.stage, key)} ${s.followProductConfig ? "now follows the product configuration" : "now applies regardless of the product configuration"}.` });
    }
  }
  const xb = a.creditBands ?? [];
  const yb = b.creditBands ?? [];
  const n = Math.max(xb.length, yb.length);
  for (let i = 0; i < n; i++) {
    const p = xb[i];
    const q = yb[i];
    if (!p) out.push({ kind: "ROUTE_ADDED", text: `Credit route ${i + 1} added: ${bandLabel(q, i)}.` });
    else if (!q) out.push({ kind: "ROUTE_REMOVED", text: `Credit route ${i + 1} removed (was ${naira(p.minKobo)} – ${naira(p.maxKobo)}).` });
    else {
      if (p.minKobo !== q.minKobo || p.maxKobo !== q.maxKobo) out.push({ kind: "THRESHOLD", text: `Credit route ${i + 1}: ${naira(p.minKobo)} – ${naira(p.maxKobo)} → ${naira(q.minKobo)} – ${naira(q.maxKobo)}.` });
      if (p.firstReviewRoles.join() !== q.firstReviewRoles.join()) out.push({ kind: "APPROVER", text: `Credit route ${i + 1} first review: ${roleList(p.firstReviewRoles)} → ${roleList(q.firstReviewRoles)}.` });
      if (p.secondReviewRoles.join() !== q.secondReviewRoles.join()) out.push({ kind: "APPROVER", text: `Credit route ${i + 1} concurrence: ${roleList(p.secondReviewRoles)} → ${roleList(q.secondReviewRoles)}.` });
    }
  }
  return out;
}

/** Normalise untrusted input (from the editor) into a definition, or throw a message. */
export function parseDefinition(raw: unknown, family: Family): WorkflowDefinition {
  if (!raw || typeof raw !== "object") throw new Error("The workflow could not be read.");
  const r = raw as Record<string, unknown>;
  if (r.schema !== 2) return normalizeDefinition(raw, family);
  const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : typeof v === "number" ? v : Number.NaN);
  const stages = (v: unknown): RouteStage[] =>
    Array.isArray(v)
      ? v.map((s) => {
          const o = (s ?? {}) as Record<string, unknown>;
          const st: RouteStage = { stage: String(o.stage) as ApprovalStage, minKobo: num(o.minKobo), maxKobo: num(o.maxKobo) };
          if (o.followProductConfig === true) st.followProductConfig = true;
          return st;
        })
      : [];
  const routesIn = (r.routes ?? {}) as Record<string, unknown>;
  const routes: WorkflowDefinition["routes"] = {};
  for (const { key } of ROUTES[family]) routes[key] = stages(routesIn[key]);
  const def: WorkflowDefinition = { schema: 2, family, routes };
  if (family !== "ALTPHONES") {
    def.creditBands = Array.isArray(r.creditBands)
      ? r.creditBands.map((b) => {
          const o = (b ?? {}) as Record<string, unknown>;
          const roles = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
          return { minKobo: num(o.minKobo) ?? Number.NaN, maxKobo: num(o.maxKobo) ?? Number.NaN, firstReviewRoles: roles(o.firstReviewRoles), secondReviewRoles: roles(o.secondReviewRoles) };
        })
      : [];
  }
  return def;
}

/** Key-order-independent JSON (stored definitions come back from jsonb with their keys reordered). */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x && typeof x === "object")
    return `{${Object.keys(x as Record<string, unknown>)
      .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((x as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(x);
}
export const sameDefinition = (a: WorkflowDefinition, b: WorkflowDefinition) => canonical(a) === canonical(b);
