// The customer dots as one binary bundle:
// deck.gl draws it with binary attributes, and the tooltip, selection, drill
// ring and legends read it by dot index, so no per-dot object exists. Built in
// the worker from the territory (every in-view premise, no cap), or on the
// main thread from /api/genie/points rows while the map is on the server
// routes, so the layer code has one input.
//
// A territory DotSet has no string keys: a click resolves its row through
// POST /api/map/rows, a drill subject its rows through POST /api/map/find.
import type { ActiveOutagePointRow, PointRow } from "../mapTypes";
import {
  type MapQuery, type ProgramRef, type Territory,
  FLAG, PFLAG, activeOutageRows, dotRows, outageFlag, roundDoubleHalfUp, themeEntry,
} from "./aggregate";
import { codeValue, nullBit } from "./territoryFormat";

// Numeric dot fields (PointRow's names); NaN = null.
export const DOT_NUMS = [
  "recent_complaint_count_90d", "premise_complaint_count_90d", "recent_outage_minutes_90d",
  "digital_adoption_score", "complaint_risk_pct", "attention_score",
] as const;
export type DotNum = (typeof DOT_NUMS)[number];
// Category dot fields (PointRow's names): code 0 = null, k = dicts[field][k].
export const DOT_CODES = [
  "customer_class", "engagement_tier", "churn_risk_band", "complaint_risk_tier", "complaint_risk_category",
] as const;
export type DotCode = (typeof DOT_CODES)[number];
// The territory column behind each category field.
const CODE_SOURCE: Record<DotCode, string> = {
  customer_class: "customer_class", engagement_tier: "engagement_tier", churn_risk_band: "churn_risk_band",
  complaint_risk_tier: "risk_tier", complaint_risk_category: "top_category",
};
export const DOT_FLAG = { payment_stressed: 1, critical_care: 2, is_enrolled: 4, has_der: 8, in_focus: 16 } as const;

export interface DotSet {
  n: number;
  // The territory version the rows index, or null for server rows.
  version: string | null;
  // Territory row per dot (in draw order), or null for server rows.
  rows: Int32Array | null;
  // The /points rows (server path), in dot order, or null.
  points: PointRow[] | null;
  positions: Float64Array; // lon, lat per dot
  nums: Record<DotNum, Float32Array>;
  codes: Record<DotCode, Uint8Array>;
  dicts: Record<DotCode, (string | null)[]>;
  flags: Uint8Array;
  // Whether the flags carry the program's adoption / a cohort's in_focus.
  program: string | null;
  cohort: boolean;
}

const numArrays = (n: number) =>
  Object.fromEntries(DOT_NUMS.map((f) => [f, new Float32Array(n)])) as Record<DotNum, Float32Array>;
const codeArrays = (n: number) =>
  Object.fromEntries(DOT_CODES.map((f) => [f, new Uint8Array(n)])) as Record<DotCode, Uint8Array>;

// Every dot /points would return for q (no LIMIT, no sampling), with the
// fields it would carry: the customer's signals, the premise's pinned
// complaints (narrowed to the theme when one is chosen, as /points'
// PREMISE_COMPLAINTS_90D join is), and the program's adoption when given.
export function territoryDots(t: Territory, q: MapQuery, program?: ProgramRef | null): DotSet {
  // Draw order as /points returns its rows (attention_score DESC, so the
  // highest-attention dots are drawn first, under the rest), then by row.
  const rows = byAttentionDesc(t, dotRows(t, q));
  const n = rows.length;
  const positions = new Float64Array(2 * n);
  const nums = numArrays(n), codes = codeArrays(n), flags = new Uint8Array(n);
  const themeCode = q.complaintTheme ? (t.theme.codeOf.get(q.complaintTheme) ?? -1) : 0;
  // Hot loop: every column, bitmap and lookup hoisted (at 500k dots, per-dot
  // property and Map lookups dominate).
  const { int, lat, lon, pComplaint } = t;
  const cComplaints = int.recent_complaint_count_90d, cPinned = int.complaints_premise_90d;
  const cOutage = int.recent_outage_minutes_90d, cDigital = int.digital_adoption_score, cAttn = int.attention_score;
  const nullBits = t.dt.tables.premise.nulls;
  const nDigital = nullBits.digital_adoption_score, nAttn = nullBits.attention_score;
  const oNum = nums, oCodes = DOT_CODES.map((f) => codes[f]), srcCodes = DOT_CODES.map((f) => t.cat[CODE_SOURCE[f]]);
  const pf = t.flags, fPay = FLAG.payment_stressed_flag, fCare = FLAG.critical_care_flag;
  const pcode = program ? (t.program.codeOf.get(program.program_id) ?? -1) : 0;
  const pStart = t.program.csr.start, pCode = t.program.code, pFlags = t.program.flags;
  const cohort = q.cohort ?? null;
  for (let k = 0; k < n; k++) {
    const i = rows[k];
    positions[2 * k] = lon[i];
    positions[2 * k + 1] = lat[i];
    oNum.recent_complaint_count_90d[k] = cComplaints[i];
    let pinned = cPinned[i];
    if (themeCode !== 0) {
      const te = themeCode > 0 ? themeEntry(t, i, themeCode) : -1;
      pinned = te < 0 ? 0 : t.theme.premise[te];
    }
    oNum.premise_complaint_count_90d[k] = pinned;
    oNum.recent_outage_minutes_90d[k] = cOutage[i];
    oNum.digital_adoption_score[k] = nullBit(nDigital, i) ? NaN : cDigital[i];
    const p = pComplaint[i];
    oNum.complaint_risk_pct[k] = Number.isNaN(p) ? NaN : riskPct(p);
    oNum.attention_score[k] = nullBit(nAttn, i) ? NaN : cAttn[i];
    for (let c = 0; c < oCodes.length; c++) oCodes[c][k] = srcCodes[c][i];
    let f = 0;
    if (pf[i] & fPay) f |= DOT_FLAG.payment_stressed;
    if (pf[i] & fCare) f |= DOT_FLAG.critical_care;
    if (pcode > 0) {
      // programAdoption (aggregate.ts), inlined for the hot loop: is_enrolled
      // is the customer's, has_der the premise's.
      for (let e = pStart[i]; e < pStart[i + 1]; e++) {
        if (pCode[e] !== pcode) continue;
        if (pFlags[e] & PFLAG.customer_enrolled) f |= DOT_FLAG.is_enrolled;
        if (pFlags[e] & PFLAG.has_der) f |= DOT_FLAG.has_der;
        break;
      }
    }
    if (cohort && cohort[i]) f |= DOT_FLAG.in_focus;
    flags[k] = f;
  }
  const dicts = Object.fromEntries(DOT_CODES.map((f) => {
    const d = t.dt.tables.premise.desc[CODE_SOURCE[f]].dict!;
    return [f, [null, ...t.dt.header.dicts[d]]];
  })) as Record<DotCode, (string | null)[]>;
  return { n, version: t.version, rows, points: null, positions, nums, codes, dicts, flags, program: program?.program_id ?? null, cohort: !!q.cohort };
}

// ROUND(100 * p, 1) as /points computes it (roundDoubleHalfUp), without its
// string work except within float error of a .x5 boundary.
function riskPct(p: number): number {
  const y = 1000 * p;
  const frac = y - Math.floor(y);
  if (Math.abs(frac - 0.5) > 1e-6) return Math.floor(y + 0.5) / 10;
  return roundDoubleHalfUp(100 * p, 1);
}

// rows (ascending) reordered attention_score DESC, ties by row, nulls last:
// a counting sort, since the score is a small non-negative integer.
function byAttentionDesc(t: Territory, rows: Int32Array): Int32Array {
  const key = new Int32Array(rows.length);
  let max = 0;
  for (let k = 0; k < rows.length; k++) {
    const i = rows[k];
    key[k] = t.nulls("attention_score", i) ? -1 : t.int.attention_score[i];
    if (key[k] > max) max = key[k];
  }
  // Bucket b holds score max - b; the last bucket the nulls.
  const start = new Int32Array(max + 3);
  for (let k = 0; k < rows.length; k++) start[(key[k] < 0 ? max + 1 : max - key[k]) + 1]++;
  for (let b = 1; b < start.length; b++) start[b] += start[b - 1];
  const out = new Int32Array(rows.length);
  for (let k = 0; k < rows.length; k++) out[start[key[k] < 0 ? max + 1 : max - key[k]]++] = rows[k];
  return out;
}

// /points booleans may arrive as "true"/"false" (ExplorerMap's bool(); this
// module loads under Node, without the component).
const truthy = (v: unknown) => v === true || v === "true";
const toNum = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v));

// The same bundle from /api/genie/points rows (the server path).
export function pointDots(points: PointRow[], opts: { program: string | null; cohort: boolean }): DotSet {
  const n = points.length;
  const positions = new Float64Array(2 * n);
  const nums = numArrays(n), codes = codeArrays(n), flags = new Uint8Array(n);
  const dictIndex = Object.fromEntries(DOT_CODES.map((f) => [f, new Map<string, number>()])) as Record<DotCode, Map<string, number>>;
  const dicts = Object.fromEntries(DOT_CODES.map((f) => [f, [null]])) as Record<DotCode, (string | null)[]>;
  for (let k = 0; k < n; k++) {
    const p = points[k];
    positions[2 * k] = Number(p.longitude);
    positions[2 * k + 1] = Number(p.latitude);
    for (const f of DOT_NUMS) nums[f][k] = toNum(p[f]);
    for (const f of DOT_CODES) {
      const v = p[f];
      if (v === null || v === undefined || v === "") continue;
      let c = dictIndex[f].get(v);
      if (c === undefined) { c = dicts[f].length; dicts[f].push(v); dictIndex[f].set(v, c); }
      codes[f][k] = c;
    }
    let f = 0;
    if (truthy(p.payment_stressed_flag)) f |= DOT_FLAG.payment_stressed;
    if (truthy(p.critical_care_flag)) f |= DOT_FLAG.critical_care;
    if (truthy(p.is_enrolled)) f |= DOT_FLAG.is_enrolled;
    if (truthy(p.has_der)) f |= DOT_FLAG.has_der;
    if (truthy(p.in_focus)) f |= DOT_FLAG.in_focus;
    flags[k] = f;
  }
  return { n, version: null, rows: null, points, positions, nums, codes, dicts, flags, program: opts.program, cohort: opts.cohort };
}

export const EMPTY_DOTS: DotSet = pointDots([], { program: null, cohort: false });

export const dotCode = (d: DotSet, f: DotCode, k: number) => d.dicts[f][d.codes[f][k]] ?? null;
export const dotFlag = (d: DotSet, f: keyof typeof DOT_FLAG, k: number) => (d.flags[k] & DOT_FLAG[f]) !== 0;

export function dotTransferables(d: DotSet): Transferable[] {
  const out: Transferable[] = [d.positions.buffer, d.flags.buffer];
  if (d.rows) out.push(d.rows.buffer);
  for (const f of DOT_NUMS) out.push(d.nums[f].buffer);
  for (const f of DOT_CODES) out.push(d.codes[f].buffer);
  return out;
}

// The live layer's still-out dots (exec_active_outage_points' rows, before its
// LIMIT), with `row` (and the build it indexes) in place of the string keys.
export type TerritoryOutagePoint = Omit<ActiveOutagePointRow, "account_number" | "premise_number"> & { row: number; version: string };

export function territoryOutagePoints(t: Territory, q: Pick<MapQuery, "bounds">): TerritoryOutagePoint[] {
  const ot = t.outage.t;
  const c = ot.cols;
  const iso = (v: number) => (Number.isNaN(v) ? "" : new Date(v).toISOString());
  return activeOutageRows(t, q.bounds).map(({ row, impact: k }) => ({
    row,
    version: t.version,
    latitude: t.lat[row],
    longitude: t.lon[row],
    customer_class: codeValue(t.dt, ot, "customer_class", k) ?? "",
    critical_care_flag: outageFlag(t, k, "critical_care_flag"),
    priority_restoration_flag: outageFlag(t, k, "priority_restoration_flag"),
    out_since: iso((c.out_since as Float64Array)[k]),
    estimated_restoration_at: iso((c.estimated_restoration_at as Float64Array)[k]),
    minutes_out_so_far: Number((c.minutes_out_so_far as ArrayLike<number>)[k]),
    cause_code: codeValue(t.dt, ot, "cause_code", k) ?? "",
    weather_category: codeValue(t.dt, ot, "weather_category", k) ?? "",
    crew_status: codeValue(t.dt, ot, "crew_status", k) ?? "",
    active_outage_id: codeValue(t.dt, ot, "active_outage_id", k) ?? "",
  }));
}

// ─────────────────────────────── paint ──────────────────────────────────

type Rgb = [number, number, number];

export interface PaintOpts {
  field: DotNum;
  min: number;
  max: number;
  // The value → colour ramp (mapConstants.colorForValue, bound to min/max/reversed).
  color: (v: number) => Rgb | readonly number[];
  // Program lens: binary adoption colours instead of the ramp.
  program: null | { derComparison: boolean; enrolledDetected: Rgb; detectedOnly: Rgb; enrolledOnly: Rgb; neither: Rgb };
  // Lit dots: the drilled subject's when one is drilled, else the box/lasso
  // selection's (null = all); and, once a cohort's dots have landed, its own.
  drill: ((k: number) => boolean) | null;
  selection: Uint8Array | null;
  cohortReady: boolean;
  radius: number; // metres, the base radius
}

// Per-dot colour (RGBA) and radius as binary attributes: the rules the dots
// layer's accessors applied per PointRow. The ramp is evaluated once per
// distinct value (counts, minutes, scores: few distinct values).
export function dotPaint(d: DotSet, o: PaintOpts): { colors: Uint8Array; radii: Float32Array } {
  const n = d.n;
  const colors = new Uint8Array(4 * n), radii = new Float32Array(n);
  const values = d.nums[o.field], flags = d.flags;
  const span = o.max - o.min || 1;
  const cache = new Map<number, Rgb | readonly number[]>();
  const R = o.radius;
  for (let k = 0; k < n; k++) {
    const inSel = o.drill ? o.drill(k) : (!o.selection || o.selection[k] === 1);
    const lit = inSel && (!o.cohortReady || (flags[k] & DOT_FLAG.in_focus) !== 0);
    let rgb: Rgb | readonly number[], a: number;
    if (o.program) {
      const e = (flags[k] & DOT_FLAG.is_enrolled) !== 0, det = (flags[k] & DOT_FLAG.has_der) !== 0;
      let relevant: boolean;
      if (o.program.derComparison) {
        if (e && det)   { rgb = o.program.enrolledDetected; relevant = true; }
        else if (det)   { rgb = o.program.detectedOnly;     relevant = true; }
        else if (e)     { rgb = o.program.enrolledOnly;     relevant = true; }
        else            { rgb = o.program.neither;          relevant = false; }
      } else if (e)     { rgb = o.program.enrolledDetected; relevant = true; }
      else              { rgb = o.program.neither;          relevant = false; }
      const a0 = relevant ? 235 : 26;
      a = lit ? a0 : Math.min(a0, 18);
      radii[k] = relevant ? R * 1.5 : R * 0.8;
    } else {
      const raw = values[k];
      const v = Number.isFinite(raw) ? raw : 0; // num(): a null value is 0
      let c = cache.get(v);
      if (c === undefined) { c = o.color(v); cache.set(v, c); }
      rgb = c;
      a = lit ? 235 : 30;
      radii[k] = R + ((v - o.min) / span) * R;
    }
    colors[4 * k] = rgb[0]; colors[4 * k + 1] = rgb[1]; colors[4 * k + 2] = rgb[2]; colors[4 * k + 3] = a;
  }
  return { colors, radii };
}
