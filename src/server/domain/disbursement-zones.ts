/**
 * Disbursement zones, as the Super Admin set them up (Admin → Disbursement routing). Used only for Disbursement
 * Officer anti-collusion routing; agent banking keeps its own North / South split (roles.ts zoneForRegion).
 */
import type { Db } from "../db";
import { statesForZone } from "./roles";

type Q = Db;

export interface Zone {
  id: string;
  name: string;
  states: string[];
}
export interface ZoneSet {
  zones: Zone[];
  byState: Map<string, Zone>;
  /** Officers placed in a zone directly by the Super Admin. */
  byOfficer: Map<string, Zone>;
}

export async function loadZones(q: Q): Promise<ZoneSet> {
  const zones = (
    await q.query<Zone>(
      `SELECT z.id, z.name, coalesce(array_agg(s.state ORDER BY s.state) FILTER (WHERE s.state IS NOT NULL), '{}') AS states
         FROM disbursement_zones z LEFT JOIN disbursement_zone_states s ON s.zone_id = z.id
        WHERE z.active GROUP BY z.id ORDER BY z.name`,
    )
  ).rows;
  const byId = new Map(zones.map((z) => [z.id, z]));
  const byState = new Map<string, Zone>();
  for (const z of zones) for (const s of z.states) byState.set(s, z);
  const byOfficer = new Map<string, Zone>();
  for (const r of (await q.query<{ staff_id: string; zone_id: string }>("SELECT staff_id, zone_id FROM disbursement_officer_zones")).rows) {
    const z = byId.get(r.zone_id);
    if (z) byOfficer.set(r.staff_id, z);
  }
  return { zones, byState, byOfficer };
}

/** The zone for a state. Older records holding NORTH / SOUTH resolve through the states of that legacy split. */
export function zoneOfRegion(set: ZoneSet, region: string | null | undefined): Zone | null {
  if (!region) return null;
  const r = region.trim().toUpperCase();
  const direct = set.byState.get(r);
  if (direct) return direct;
  if (r === "NORTH" || r === "SOUTH") {
    const hits = new Set(statesForZone(r).map((s) => set.byState.get(s)).filter((z): z is Zone => !!z));
    return hits.size === 1 ? [...hits][0] : null; // split across several zones: ambiguous, so no zone
  }
  return null;
}

/** An officer's zone: placed directly by the Super Admin, else from the state on their staff profile. */
export function zoneOfOfficer(set: ZoneSet, staffId: string, region: string | null | undefined): Zone | null {
  return set.byOfficer.get(staffId) ?? zoneOfRegion(set, region);
}
