// Saved focus groups: turning the active cohort's definer into a definition
// that can be stored (appState.ts), and a stored shape back into territory
// rows. A group stores how its cohort was built, never its members, so it is
// re-evaluated against the current data when loaded.
import type { Bounds, Filters } from "./aggregate";
import type { FocusFilterStrings, FocusGroupDefinition, FocusGroupGrain, FocusGroupStats } from "../appState";
import { pointInPolygon } from "../mapGeometry";
import { FOCUS_GROUP_MAX_CELLS, FOCUS_GROUP_MAX_VERTICES } from "../focusLimits";

// The /api/focus/set body fields a definition can come from.
export interface FocusDefLike {
  sql?: string;
  sqlSig?: string;
  filters?: FocusFilterStrings;
  hex?: { cellId: string; resolution: number };
  hexes?: string[];
  hexRes?: number;
  premiseNumbers?: string[];
  accountNumbers?: string[];
  rows?: string;
  grain?: string;
}

const asGrain = (g: string | undefined): FocusGroupGrain =>
  g === "premise" || g === "customer" || g === "owner" ? g : null;

// Every n-th vertex, so a long lasso fits the server's cap (the shape is a
// hand-drawn outline: dropping vertices only smooths it).
export function thinRing(ring: [number, number][], max = FOCUS_GROUP_MAX_VERTICES): [number, number][] {
  if (ring.length <= max) return ring;
  const step = ring.length / max;
  return Array.from({ length: max }, (_, k) => ring[Math.floor(k * step)]);
}

// The definition for the active cohort, or null when it can't be saved (too
// many cells, or a drawn area that isn't over the territory's dots: only
// those can be drawn again on load). `poly` is the drawn outline; `draw` the
// attribute filters and complaint theme the drawn dots were shown with.
export interface DrawnOver { filters?: FocusFilterStrings; complaintTheme?: string }
export function definitionFor(
  def: FocusDefLike, poly: [number, number][] | null, draw?: DrawnOver,
): FocusGroupDefinition | null {
  if (def.sql?.trim()) return { kind: "sql", sql: def.sql.trim(), ...(def.sqlSig ? { sqlSig: def.sqlSig } : {}) };
  if (def.filters) return { kind: "filters", filters: { ...def.filters } };
  if (def.hex) return { kind: "hexes", resolution: def.hex.resolution, cells: [def.hex.cellId], grain: asGrain(def.grain) };
  if (def.hexes?.length && def.hexRes !== undefined) {
    return def.hexes.length > FOCUS_GROUP_MAX_CELLS ? null
      : { kind: "hexes", resolution: def.hexRes, cells: [...def.hexes], grain: asGrain(def.grain) };
  }
  if (def.rows && poly && poly.length >= 3) {
    const filters = draw?.filters && Object.values(draw.filters).some((v) => v) ? { ...draw.filters } : undefined;
    return {
      kind: "shape", polygon: thinRing(poly), grain: asGrain(def.grain),
      ...(filters ? { filters } : {}), ...(draw?.complaintTheme ? { complaintTheme: draw.complaintTheme } : {}),
    };
  }
  return null;
}

// The /focus/set filter strings as the territory's Filters (the lists the
// routes parse from the same strings).
export function stringsToTerritoryFilters(f: FocusFilterStrings | undefined): Filters {
  const list = (v: string | undefined) => (v ? v.split(",") : undefined);
  return {
    customerClasses: list(f?.customerClasses), usageBands: list(f?.usageBands),
    engagementTiers: list(f?.engagementTiers), issueFlags: list(f?.issueFlags),
  };
}

export function boundsOf(ring: [number, number][]): Bounds {
  let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
  for (const [x, y] of ring) { west = Math.min(west, x); east = Math.max(east, x); south = Math.min(south, y); north = Math.max(north, y); }
  return { west, east, south, north };
}

// Territory rows of the dots inside the shape (dots from a territory query
// over its bounds).
export function rowsInShape(dots: { n: number; rows: Int32Array | null; positions: Float64Array }, ring: [number, number][]): Uint32Array {
  if (!dots.rows) return new Uint32Array(0);
  const out: number[] = [];
  for (let k = 0; k < dots.n; k++) {
    if (pointInPolygon(dots.positions[2 * k], dots.positions[2 * k + 1], ring)) out.push(dots.rows[k]);
  }
  return Uint32Array.from(out);
}

// A short description of how a group was built, for the saved list.
export function describeDefinition(d: FocusGroupDefinition): string {
  switch (d.kind) {
    case "sql": return "Ask the Map";
    case "filters": return "Attributes";
    case "hexes": return d.cells.length === 1 ? "1 hex" : `${d.cells.length} hexes`;
    case "shape": return "Drawn area";
  }
}

// The group analytics (/api/genie/group) the focus panel shows, reduced to the
// figures saved with a group. Issue counts are out of `n`, the analytics' rows.
export interface AnalyticsLike {
  n: number;
  distinctOwners?: number;
  residential?: number;
  commercial?: number;
  issues?: {
    payment_stressed: number; churn_high: number; critical_care: number; complaints_2plus: number; heavy_outages: number;
    total_complaints_90d: number; avg_digital_adoption: number; avg_outage_min: number;
  };
  load: { groupKwh: number | null; territoryKwh: number | null };
  themes?: { sub_category: string; n: number }[];
}

// Warehouse numbers can arrive as strings.
const finiteOrNull = (v: unknown): number | null => {
  const x = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof x === "number" && Number.isFinite(x) ? x : null;
};
const intOrNull = (v: unknown): number | null => { const x = finiteOrNull(v); return x === null ? null : Math.max(0, Math.round(x)); };

export function statsFromAnalytics(a: AnalyticsLike): FocusGroupStats {
  const i = a.issues;
  return {
    residential: intOrNull(a.residential), commercial: intOrNull(a.commercial), owners: intOrNull(a.distinctOwners),
    sampleSize: intOrNull(a.n),
    paymentStressed: intOrNull(i?.payment_stressed), dissatisfied: intOrNull(i?.churn_high),
    criticalCare: intOrNull(i?.critical_care), complaints2plus: intOrNull(i?.complaints_2plus),
    heavyOutages: intOrNull(i?.heavy_outages), complaints90d: intOrNull(i?.total_complaints_90d),
    avgOutageMin: finiteOrNull(i?.avg_outage_min), digitalAdoption: finiteOrNull(i?.avg_digital_adoption),
    avgMonthlyKwh: finiteOrNull(a.load?.groupKwh), territoryMonthlyKwh: finiteOrNull(a.load?.territoryKwh),
    topThemes: (a.themes ?? []).filter((t) => /^[A-Za-z0-9_ ]{1,60}$/.test(t.sub_category)).slice(0, 3)
      .map((t) => ({ theme: t.sub_category, n: intOrNull(t.n) ?? 0 })),
  };
}
