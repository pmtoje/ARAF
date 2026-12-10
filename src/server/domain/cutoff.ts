/**
 * Disbursement cutoff (Dec 2026): 3:00 pm Lagos time (bank process flow; was 4:00 pm), configurable by the Super Admin. A facility that becomes
 * ready for disbursement after the cutoff, or on a weekend, is for the next business day. ARAF shows this on the
 * disbursement queue and the request; it never moves money (core banking stays with authorised staff).
 * Public holidays are skipped too: they are the Super Admin's list (Admin > SLA reminders), maintained as they are
 * declared, never a fixed calendar.
 */
import type { Db } from "../db";
import { withTx } from "../db";
import type { Ctx } from "../context";
import { audit } from "../audit";
import { forbidden, invalid } from "../errors";
import { holdsRole } from "./access";
import { fromLagos, lagosParts } from "../time";

export const DEFAULT_CUTOFF = "15:00";

export async function cutoffTime(q: Db): Promise<string> {
  const r = (await q.query<{ t: string }>("SELECT to_char(cutoff_time, 'HH24:MI') AS t FROM disbursement_settings WHERE id = 1")).rows[0];
  return r?.t ?? DEFAULT_CUTOFF;
}

/** "16:00" → "4:00 pm". */
export function cutoffLabel(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

const isWeekend = (y: number, m: number, d: number) => {
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return w === 0 || w === 6;
};
const key = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The public holidays the Super Admin has declared (YYYY-MM-DD). One list for SLAs, the cut-off and RM due times. */
export async function bankHolidays(q: Db): Promise<string[]> {
  const r = (await q.query<{ h: string[] | null }>("SELECT to_json(holidays) AS h FROM sla_policy WHERE id = 1")).rows[0];
  return (r?.h ?? []).map(String);
}

/** Is this Lagos day a business day (not a weekend, not a declared public holiday)? */
export function isBusinessDay(y: number, m: number, d: number, holidays: readonly string[] = []): boolean {
  return !isWeekend(y, m, d) && !holidays.includes(key(y, m, d));
}

/** The Lagos business day a facility that became ready at `at` is processed on (YYYY-MM-DD), and whether it missed the cutoff. */
export function processingDay(at: Date, hhmm: string, holidays: readonly string[] = []): { date: string; afterCutoff: boolean } {
  const p = lagosParts(at);
  const [ch, cm] = hhmm.split(":").map(Number);
  const late = p.hour * 60 + p.minute >= ch * 60 + cm;
  let day = fromLagos(p.year, p.month, p.day, 12);
  let afterCutoff = late || !isBusinessDay(p.year, p.month, p.day, holidays);
  if (late) day = new Date(day.getTime() + 86_400_000);
  for (let q = lagosParts(day); !isBusinessDay(q.year, q.month, q.day, holidays); q = lagosParts(day)) {
    day = new Date(day.getTime() + 86_400_000);
    afterCutoff = true;
  }
  const q = lagosParts(day);
  return { date: key(q.year, q.month, q.day), afterCutoff };
}

export async function setCutoffTime(ctx: Ctx, hhmm: string, reason: string) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const t = (hhmm ?? "").trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw invalid("Enter the cutoff as HH:MM (24-hour, Lagos time).", { cutoff: "Use HH:MM, e.g. 16:00." });
  const why = (reason ?? "").trim();
  if (why.length < 5) throw invalid("Give the reason for the change.", { reason: "Reason required." });
  return withTx(async (tx) => {
    if (!(await holdsRole(tx, actor.staffId, "SUPER_ADMIN"))) throw forbidden("Only a Super Admin can change the disbursement cutoff.");
    const before = await cutoffTime(tx);
    await tx.query("INSERT INTO disbursement_settings (id, cutoff_time, updated_by, updated_at) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET cutoff_time = $1, updated_by = $2, updated_at = $3", [t, actor.staffId, ctx.now]);
    await audit(tx, ctx, { action: "DISBURSEMENT_CUTOFF_CHANGED", actorRole: "SUPER_ADMIN", reason: why, details: { before, after: t } });
  });
}
