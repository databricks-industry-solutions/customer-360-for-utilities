// The map's cells and dots, computed in the browser from the territory
// Pure functions — no DOM, no Node — so the
// territory worker, the unit tests and the parity harness
// (app/scripts/map-parity.ts) all run this same code.
//
// Each function reproduces one warehouse route exactly: the same population,
// filters, fields and rounding.
//   cells()             ← POST /api/genie/cells             (exec_map_cells.sql)
//   programCells()      ← POST /api/genie/program-cells     (exec_map_program_cells.sql)
//   activeOutageCells() ← POST /api/genie/active-outage-cells (exec_map_active_outage_cells.sql)
//   dotRows()           ← POST /api/genie/points, every match (geniePlugin fetchMapPoints, before its LIMIT)
//
// Rounding: Spark's ROUND on a DECIMAL ratio is half-up on the exact
// quotient (its intermediate scale is far finer than any gap to a rounding
// boundary at these counts), so ratios round with integer arithmetic here.
// avg_complaint_risk_pct is ROUND(100.0 * AVG(float)), a double whose sum
// order Spark doesn't fix; it can differ by 0.1 only at a rounding boundary.
import {
  type DecodedTable, type DecodedTerritory, decodeTerritory, dequantize, h3Hex, isNull,
} from "./territoryFormat";
import {
  H3_RES, OUTAGE_FLAGS, PREMISE_FLAGS, PROGRAM_FLAGS, T_OUTAGE, T_PREMISE, T_PROGRAM, T_SHARED, T_THEME, h3Col, h3Table,
} from "./territorySchema";

// ─────────────────────────────── territory ───────────────────────────────

export const FLAG = Object.fromEntries(PREMISE_FLAGS.map((f, b) => [f, 1 << b])) as Record<(typeof PREMISE_FLAGS)[number], number>;
export const PFLAG = Object.fromEntries(PROGRAM_FLAGS.map((f, b) => [f, 1 << b])) as Record<(typeof PROGRAM_FLAGS)[number], number>;
const OFLAG = Object.fromEntries(OUTAGE_FLAGS.map((f, b) => [f, 1 << b])) as Record<(typeof OUTAGE_FLAGS)[number], number>;

type Ints = Uint8Array | Uint16Array | Uint32Array | Int32Array;

// A per-row index into a child table sorted by row: rows i's entries are
// [start[i], start[i + 1]).
interface Csr { start: Uint32Array }

export interface Territory {
  dt: DecodedTerritory;
  version: string;
  rows: number;
  lat: Float64Array;
  lon: Float64Array;
  // h3 codes per resolution (1-based into cells[res]) and the cells' hex ids.
  h3: Record<number, Ints>;
  cellHex: Record<number, string[]>;
  flags: Uint8Array;
  // Category codes and the code of each value, per category column.
  cat: Record<string, Uint8Array>;
  catCode: Record<string, Map<string, number>>;
  int: Record<string, Ints>;
  nulls: (col: string, i: number) => boolean;
  pComplaint: Float32Array;
  // -1 = the only premise of its customer in the territory; else the
  // customer's index among multi-premise customers.
  sharedCustomer: Int32Array;
  theme: { csr: Csr; code: Ints; customer: Ints; premise: Ints; unmapped: Ints; names: string[]; codeOf: Map<string, number> };
  program: { csr: Csr; code: Ints; flags: Uint8Array; codeOf: Map<string, number> };
  outage: { csr: Csr; t: DecodedTable };
}

function csr(rows: number, rowCol: Ints): Csr {
  const start = new Uint32Array(rows + 1);
  for (let k = 0; k < rowCol.length; k++) start[rowCol[k] + 1]++;
  for (let i = 0; i < rows; i++) start[i + 1] += start[i];
  return { start };
}

const codeMap = (values: string[]) => new Map(values.map((v, k) => [v, k + 1]));

export function prepareTerritory(payload: ArrayBuffer | Uint8Array): Territory {
  const dt = decodeTerritory(payload);
  const p = dt.tables[T_PREMISE];
  const rows = p.rows;
  const h3: Record<number, Ints> = {}, cellHex: Record<number, string[]> = {};
  // Hot columns are widened to Int32Array once, so the per-camera loops read
  // one array type (V8 specialises them; mixed u8/u16/u32 reads don't).
  const i32 = (a: Ints) => (a instanceof Int32Array ? a : Int32Array.from(a));
  for (const res of H3_RES) {
    h3[res] = i32(p.cols[h3Col(res)] as Ints);
    cellHex[res] = Array.from(dt.tables[h3Table(res)].cols.cell as BigUint64Array, h3Hex);
  }
  const cat: Record<string, Uint8Array> = {}, catCode: Record<string, Map<string, number>> = {};
  const int: Record<string, Ints> = {};
  for (const d of Object.values(p.desc)) {
    if (d.dict) { cat[d.name] = p.cols[d.name] as Uint8Array; catCode[d.name] = codeMap(dt.header.dicts[d.dict]); }
    else if (["u8", "u16", "u32", "i32"].includes(d.type) && !d.quant && !d.name.startsWith("h3_res") && d.name !== "flags") {
      // A null is stored as 0, which is what every SUM and threshold needs.
      int[d.name] = i32(p.cols[d.name] as Ints);
    }
  }
  const sharedCustomer = new Int32Array(rows).fill(-1);
  const sh = dt.tables[T_SHARED];
  for (let k = 0; k < sh.rows; k++) sharedCustomer[(sh.cols.row as Ints)[k]] = (sh.cols.customer as Ints)[k];
  const th = dt.tables[T_THEME], pr = dt.tables[T_PROGRAM], ou = dt.tables[T_OUTAGE];
  return {
    dt, version: dt.header.source_version, rows,
    lat: dequantize(p, "lat"), lon: dequantize(p, "lon"),
    h3, cellHex, flags: p.cols.flags as Uint8Array, cat, catCode, int,
    nulls: (col, i) => isNull(p, col, i),
    pComplaint: p.cols.p_complaint_30d as Float32Array,
    sharedCustomer,
    theme: {
      csr: csr(rows, th.cols.row as Ints), code: th.cols.theme as Ints,
      customer: th.cols.complaints_customer as Ints, premise: th.cols.complaints_premise as Ints,
      unmapped: th.cols.complaints_unmapped as Ints,
      names: dt.header.dicts.theme, codeOf: codeMap(dt.header.dicts.theme),
    },
    program: { csr: csr(rows, pr.cols.row as Ints), code: pr.cols.program as Ints, flags: pr.cols.flags as Uint8Array, codeOf: codeMap(dt.header.dicts.program) },
    outage: { csr: csr(rows, ou.cols.row as Ints), t: ou },
  };
}

// ──────────────────────────────── queries ────────────────────────────────

export type Grain = "premise" | "customer" | "owner";

export interface Bounds { south: number; north: number; west: number; east: number }

export interface Filters {
  customerClasses?: string[];
  usageBands?: string[];
  engagementTiers?: string[];
  // payment_stress, churn_high, critical_care, frequent_outages, high_complaints, liheap
  issueFlags?: string[];
}

export interface MapQuery {
  bounds: Bounds;
  resolution: number;       // H3 5–9 (anything else is 7, as the SQL's CASE)
  filters?: Filters;
  complaintTheme?: string;  // "" / undefined = all complaints
  grain?: Grain;            // default customer; owner counts as customer (the SQL's ELSE)
  // The focus cohort as a row mask (1 = in the cohort), or null for none.
  cohort?: Uint8Array | null;
}

// The rail's attribute filter (exec_map_cells / buildFilterSql), compiled:
// lists AND together, issue flags OR within themselves, NULLs never match
// (a NULL category is code 0, never in a table). Category tables are
// indexed by code; a value the territory has never seen matches nothing
// (the SQL's array_contains).
export interface CompiledFilter {
  cls: Uint8Array | null; usage: Uint8Array | null; eng: Uint8Array | null;
  // Issue flags: any of these premise.flags bits, churn = high, outage ≥ 180,
  // complaints ≥ 2. anyFlag false = no issue-flag filter.
  anyFlag: boolean; flagBits: number; churnHigh: number; outage: boolean; complaints: boolean;
}

function table(t: Territory, col: string, values: string[] | undefined): Uint8Array | null {
  if (!values || values.length === 0) return null;
  const m = t.catCode[col], out = new Uint8Array(256);
  for (const v of values) { const c = m.get(v); if (c !== undefined) out[c] = 1; }
  return out;
}

export function compileFilter(t: Territory, f: Filters | undefined): CompiledFilter | null {
  const cls = table(t, "customer_class", f?.customerClasses);
  const usage = table(t, "usage_band", f?.usageBands);
  const eng = table(t, "engagement_tier", f?.engagementTiers);
  const fs = new Set(f?.issueFlags ?? []);
  if (!cls && !usage && !eng && fs.size === 0) return null;
  let flagBits = 0;
  if (fs.has("payment_stress")) flagBits |= FLAG.payment_stressed_flag;
  if (fs.has("critical_care")) flagBits |= FLAG.critical_care_flag;
  if (fs.has("liheap")) flagBits |= FLAG.liheap_eligible;
  return {
    cls, usage, eng, anyFlag: fs.size > 0, flagBits,
    churnHigh: fs.has("churn_high") ? (t.catCode.churn_risk_band.get("high") ?? -1) : -2,
    outage: fs.has("frequent_outages"), complaints: fs.has("high_complaints"),
  };
}

// Whether row i passes a compiled filter (null = no filter).
export function passes(t: Territory, cf: CompiledFilter | null, i: number): boolean {
  if (cf === null) return true;
  if (cf.cls !== null && cf.cls[t.cat.customer_class[i]] === 0) return false;
  if (cf.usage !== null && cf.usage[t.cat.usage_band[i]] === 0) return false;
  if (cf.eng !== null && cf.eng[t.cat.engagement_tier[i]] === 0) return false;
  if (!cf.anyFlag) return true;
  return (t.flags[i] & cf.flagBits) !== 0
    || t.cat.churn_risk_band[i] === cf.churnHigh
    || (cf.outage && (t.int.recent_outage_minutes_90d as Int32Array)[i] >= 180)
    || (cf.complaints && (t.int.recent_complaint_count_90d as Int32Array)[i] >= 2);
}

interface RowFilter { (i: number): boolean }

// The same filter as a predicate (null = no filter).
export function attributeFilter(t: Territory, f: Filters | undefined): RowFilter | null {
  const cf = compileFilter(t, f);
  return cf === null ? null : (i) => passes(t, cf, i);
}

// The theme entry of row i for theme code c, or -1.
export function themeEntry(t: Territory, i: number, c: number): number {
  const s = t.theme.csr.start;
  for (let k = s[i]; k < s[i + 1]; k++) if (t.theme.code[k] === c) return k;
  return -1;
}

function inView(t: Territory, b: Bounds): RowFilter {
  const { lat, lon } = t;
  return (i) => lat[i] >= b.south && lat[i] <= b.north && lon[i] >= b.west && lon[i] <= b.east;
}

const resOf = (r: number) => (Number.isInteger(r) && r >= 5 && r <= 9 ? r : 7);

// ROUND(scale * num / den, digits) for num ≥ 0, den > 0, half-up on the exact
// quotient (Spark DECIMAL ROUND).
export function roundRatio(num: number, den: number, scale: number, digits: number): number {
  const m = 10 ** digits;
  return Math.floor((2 * scale * m * num + den) / (2 * den)) / m;
}

// ROUND(x, digits) for a DOUBLE: Spark rounds the shortest decimal string of
// the double half-up (BigDecimal(d).setScale), as JS's toString prints it.
export function roundDoubleHalfUp(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0;
  const s = Math.abs(x).toString();
  if (s.includes("e")) return Number(Math.abs(x).toFixed(digits)) * (neg ? -1 : 1);
  const [ip, fp = ""] = s.split(".");
  if (fp.length <= digits) return x;
  const keep = BigInt(ip + fp.slice(0, digits));
  const up = fp.charCodeAt(digits) >= 53; // '5'
  const v = Number(up ? keep + 1n : keep) / 10 ** digits;
  return neg ? -v : v;
}

// ───────────────────────────────── cells ─────────────────────────────────

// exec_map_cells.sql's output row.
export interface CellRow {
  h3_index: string;
  n_customers: number; n_residential: number; n_commercial: number;
  n_payment_stressed: number; pct_payment_stressed: number;
  n_churn_high: number; pct_churn_high: number;
  n_critical_care: number; pct_critical_care: number;
  n_liheap: number; pct_liheap: number;
  n_engagement_high: number; pct_engagement_high: number;
  n_high_usage: number; pct_high_usage: number;
  avg_digital_adoption: number;
  sum_outage_minutes_90d: number; avg_outage_min_per_customer_90d: number;
  sum_complaints_90d: number; complaints_per_1k_90d: number; n_complaints_unmapped: number;
  avg_complaint_risk_pct: number | null;
  n_risk_high: number; pct_risk_high: number;
  n_risk_elevated_plus: number; pct_risk_elevated_plus: number;
  dominant_theme: string;
  n_enrolled_any_program: number; pct_enrolled_any_program: number;
}

// Accumulator slots per cell.
const A = {
  n: 0, distinct: 1, res: 2, com: 3, ps: 4, churn: 5, cc: 6, lh: 7, eng: 8, hu: 9, dig: 10, outC: 11, outP: 12,
  pSum: 13, pN: 14, riskHigh: 15, riskElev: 16, complC: 17, complP: 18, unmapped: 19, enrolled: 20,
} as const;
const NA = 21;

// Per-resolution scratch buffers, reused across calls (cells are touched
// sparsely, so only touched slots are cleared).
const scratch = new WeakMap<Territory, Map<string, Float64Array>>();
function buffer(t: Territory, key: string, size: number): Float64Array {
  let m = scratch.get(t);
  if (!m) { m = new Map(); scratch.set(t, m); }
  let b = m.get(key);
  if (!b || b.length < size) { b = new Float64Array(size); m.set(key, b); }
  return b;
}

export interface CellsResult { cells: CellRow[]; rowsInView: number }

// The per-row scan behind cells(): adds every matching row of `rows`
// (null = all rows) into acc / themeAcc and lists newly touched cells.
interface Scan {
  acc: Float64Array; themeAcc: Float64Array; touched: number[]; seen: Set<number>; rowsInView: number;
}

// Everything a scan reads, resolved once per cells() call (the fast path
// scans many edge cells with one context).
interface ScanCtx {
  t: Territory; codes: Int32Array; bounds: Bounds; premiseGrain: boolean; cf: CompiledFilter | null;
  themeCode: number; cohort: Uint8Array | null; TS: number;
  resCode: number; comCode: number; churnHigh: number; engHigh: number; riskHigh: number; riskElev: number;
}

function scanCtx(t: Territory, q: MapQuery, res: number): ScanCtx {
  const cc = t.catCode;
  return {
    t, codes: t.h3[res] as Int32Array, bounds: q.bounds, premiseGrain: q.grain === "premise",
    cf: compileFilter(t, q.filters),
    themeCode: q.complaintTheme ? (t.theme.codeOf.get(q.complaintTheme) ?? -1) : 0,
    cohort: q.cohort ?? null, TS: t.theme.names.length + 1,
    resCode: cc.customer_class.get("Residential") ?? -1, comCode: cc.customer_class.get("Commercial") ?? -1,
    churnHigh: cc.churn_risk_band.get("high") ?? -1, engHigh: cc.engagement_tier.get("high") ?? -1,
    riskHigh: cc.risk_tier.get("high") ?? -1, riskElev: cc.risk_tier.get("elevated") ?? -1,
  };
}

function scanRows(x: ScanCtx, s: Scan, rows: Int32Array | null, from: number, to: number): void {
  const { t, codes, premiseGrain, cf, themeCode, cohort, TS, resCode, comCode, churnHigh, engHigh, riskHigh, riskElev } = x;
  const { south, north, west, east } = x.bounds;
  const { acc, themeAcc, touched, seen } = s;
  const cls = t.cat.customer_class, crb = t.cat.churn_risk_band, et = t.cat.engagement_tier, rt = t.cat.risk_tier;
  const fl = t.flags, lat = t.lat, lon = t.lon, pc = t.pComplaint, shared = t.sharedCustomer;
  const I = t.int as Record<string, Int32Array>;
  const dig = I.digital_adoption_score, outC = I.recent_outage_minutes_90d, outP = I.outage_minutes_premise_90d;
  const complC = I.complaints_customer_90d, complP = I.complaints_premise_90d, unm = I.complaints_unmapped_90d;
  const ts = t.theme.csr.start, tcode = t.theme.code, tcust = t.theme.customer, tprem = t.theme.premise, tunm = t.theme.unmapped;
  const F_PS = FLAG.payment_stressed_flag, F_CC = FLAG.critical_care_flag, F_LH = FLAG.liheap_eligible;
  const F_HU = FLAG.high_user_flag, F_EN = FLAG.enrolled_any;
  let inView = 0;

  for (let j = from; j < to; j++) {
    const i = rows === null ? j : rows[j];
    const la = lat[i], lo = lon[i];
    if (la < south || la > north || lo < west || lo > east) continue;
    if (cf !== null && !passes(t, cf, i)) continue;
    // Complaint-theme focus: the customer filed one, or (premise grain) one is pinned here.
    let te = -1;
    if (themeCode !== 0) {
      te = themeCode > 0 ? themeEntry(t, i, themeCode) : -1;
      if (te < 0) continue;
      if (!(tcust[te] > 0) && !(premiseGrain && tprem[te] > 0)) continue;
    }
    if (cohort !== null && !cohort[i]) continue;
    const c = codes[i];
    if (c === 0) continue; // no cell (the builder rejects a NULL cell, so never)
    inView++;
    const o = c * NA;
    if (acc[o] === 0) touched.push(c);
    acc[o]++;
    const k = cls[i], f = fl[i];
    if (k === resCode) acc[o + A.res]++;
    else if (k === comCode) acc[o + A.com]++;
    if (f & F_PS) acc[o + A.ps]++;
    if (f & F_CC) acc[o + A.cc]++;
    if (f & F_LH) acc[o + A.lh]++;
    if (f & F_HU) acc[o + A.hu]++;
    if (crb[i] === churnHigh) acc[o + A.churn]++;
    if (et[i] === engHigh) acc[o + A.eng]++;
    acc[o + A.dig] += dig[i];
    acc[o + A.outC] += outC[i];
    acc[o + A.outP] += outP[i];
    const p = pc[i];
    if (p === p) { acc[o + A.pSum] += p; acc[o + A.pN]++; } // p === p: not NaN (null)
    const r = rt[i];
    if (r === riskHigh) { acc[o + A.riskHigh]++; acc[o + A.riskElev]++; } else if (r === riskElev) acc[o + A.riskElev]++;
    // Pinned complaints: per premise row.
    acc[o + A.complP] += te >= 0 ? tprem[te] : complP[i];
    // Dominant theme: every row's customer-filed complaints by theme.
    const t0 = ts[i], t1 = ts[i + 1];
    if (t0 !== t1) { const tb = c * TS; for (let q2 = t0; q2 < t1; q2++) themeAcc[tb + tcode[q2]] += tcust[q2]; }
    // Customer-grain counts: each customer once per cell (cell × 2^26 +
    // customer is exact as a double; both are < 2^26).
    const sc = shared[i];
    if (sc >= 0) {
      const key = c * 0x4000000 + sc;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    acc[o + A.distinct]++;
    acc[o + A.complC] += te >= 0 ? tcust[te] : complC[i];
    acc[o + A.unmapped] += te >= 0 ? tunm[te] : unm[i];
    if (f & F_EN) acc[o + A.enrolled]++;
  }
  s.rowsInView += inView;
}

// Per resolution, for unfiltered queries: every cell's totals over all its
// rows, its rows (by cell) and its bounding box. A cell wholly in view takes
// its totals; one cut by an edge is scanned; one wholly outside is skipped.
interface CellBase { acc: Float64Array; themeAcc: Float64Array; start: Uint32Array; rows: Int32Array; box: Float64Array }
const bases = new WeakMap<Territory, Map<number, CellBase>>();
const ALL: Bounds = { south: -Infinity, north: Infinity, west: -Infinity, east: Infinity };

function cellBase(t: Territory, res: number): CellBase {
  let m = bases.get(t);
  if (!m) { m = new Map(); bases.set(t, m); }
  let b = m.get(res);
  if (b) return b;
  const nCells = t.cellHex[res].length + 1, TS = t.theme.names.length + 1;
  const s: Scan = { acc: new Float64Array(nCells * NA), themeAcc: new Float64Array(nCells * TS), touched: [], seen: new Set(), rowsInView: 0 };
  scanRows(scanCtx(t, { bounds: ALL, resolution: res }, res), s, null, 0, t.rows);
  const codes = t.h3[res];
  const start = new Uint32Array(nCells + 1);
  for (let i = 0; i < t.rows; i++) start[codes[i] + 1]++;
  for (let c = 0; c < nCells; c++) start[c + 1] += start[c];
  const fill = start.slice(0, nCells), rows = new Int32Array(t.rows);
  const box = new Float64Array(nCells * 4).fill(NaN);
  for (let i = 0; i < t.rows; i++) {
    const c = codes[i];
    rows[fill[c]++] = i;
    const o = c * 4;
    if (!(box[o] <= t.lat[i])) box[o] = t.lat[i];
    if (!(box[o + 1] >= t.lat[i])) box[o + 1] = t.lat[i];
    if (!(box[o + 2] <= t.lon[i])) box[o + 2] = t.lon[i];
    if (!(box[o + 3] >= t.lon[i])) box[o + 3] = t.lon[i];
  }
  b = { acc: s.acc, themeAcc: s.themeAcc, start, rows, box };
  m.set(res, b);
  return b;
}

export function cells(t: Territory, q: MapQuery): CellsResult {
  const res = resOf(q.resolution);
  const grain: Grain = q.grain === "premise" ? "premise" : "customer";
  const premiseGrain = grain === "premise";
  const nCells = t.cellHex[res].length + 1;
  const nThemes = t.theme.names.length;
  const TS = nThemes + 1;
  const s: Scan = {
    acc: buffer(t, `cells${res}`, nCells * NA), themeAcc: buffer(t, `themes${res}`, nCells * TS),
    touched: [], seen: new Set(), rowsInView: 0,
  };
  const { acc, themeAcc, touched } = s;
  const ctx = scanCtx(t, q, res);
  const unfiltered = ctx.cf === null && !q.complaintTheme && !q.cohort;
  try {
    if (!unfiltered) {
      scanRows(ctx, s, null, 0, t.rows);
    } else {
      // Grain doesn't change the totals (both grains' slots are kept), so one base serves both.
      const b = cellBase(t, res);
      const { south, north, west, east } = q.bounds;
      for (let c = 1; c < nCells; c++) {
        const o4 = c * 4;
        const la0 = b.box[o4], la1 = b.box[o4 + 1], lo0 = b.box[o4 + 2], lo1 = b.box[o4 + 3];
        if (!(la1 >= south && la0 <= north && lo1 >= west && lo0 <= east)) continue; // no rows, or wholly outside
        if (la0 >= south && la1 <= north && lo0 >= west && lo1 <= east) {
          const o = c * NA;
          for (let k = 0; k < NA; k++) acc[o + k] = b.acc[o + k];
          const tb = c * TS;
          for (let k = 1; k < TS; k++) themeAcc[tb + k] = b.themeAcc[tb + k];
          touched.push(c);
          s.rowsInView += acc[o];
        } else {
          scanRows(ctx, s, b.rows, b.start[c], b.start[c + 1]);
        }
      }
    }

    const out: CellRow[] = new Array(touched.length);
    touched.forEach((c, j) => {
      const o = c * NA;
      const n = acc[o + A.n];
      const pct = (k: number) => roundRatio(acc[o + k], n, 100, 1);
      // Dominant theme: the most complaints; ties go to the first name (the SQL's are arbitrary).
      let best = 0, bestCode = 0;
      const tb = c * TS;
      for (let k = 1; k <= nThemes; k++) {
        const v = themeAcc[tb + k];
        if (v > best || (v === best && v > 0 && t.theme.names[k - 1] < t.theme.names[bestCode - 1])) { best = v; bestCode = k; }
        themeAcc[tb + k] = 0;
      }
      const outSum = premiseGrain ? acc[o + A.outP] : acc[o + A.outC];
      const compl = premiseGrain ? acc[o + A.complP] : acc[o + A.complC];
      const den1k = premiseGrain ? n : acc[o + A.distinct];
      out[j] = {
        h3_index: t.cellHex[res][c - 1],
        n_customers: n, n_residential: acc[o + A.res], n_commercial: acc[o + A.com],
        n_payment_stressed: acc[o + A.ps], pct_payment_stressed: pct(A.ps),
        n_churn_high: acc[o + A.churn], pct_churn_high: pct(A.churn),
        n_critical_care: acc[o + A.cc], pct_critical_care: pct(A.cc),
        n_liheap: acc[o + A.lh], pct_liheap: pct(A.lh),
        n_engagement_high: acc[o + A.eng], pct_engagement_high: pct(A.eng),
        n_high_usage: acc[o + A.hu], pct_high_usage: pct(A.hu),
        avg_digital_adoption: roundRatio(acc[o + A.dig], n, 1, 0),
        sum_outage_minutes_90d: outSum,
        avg_outage_min_per_customer_90d: roundRatio(outSum, n, 1, 1),
        sum_complaints_90d: compl,
        complaints_per_1k_90d: roundRatio(compl, den1k, 1000, 1),
        n_complaints_unmapped: premiseGrain ? acc[o + A.unmapped] : 0,
        avg_complaint_risk_pct: acc[o + A.pN] > 0 ? roundDoubleHalfUp(100 * (acc[o + A.pSum] / acc[o + A.pN]), 1) : null,
        n_risk_high: acc[o + A.riskHigh], pct_risk_high: pct(A.riskHigh),
        n_risk_elevated_plus: acc[o + A.riskElev], pct_risk_elevated_plus: pct(A.riskElev),
        dominant_theme: bestCode ? t.theme.names[bestCode - 1] : "none",
        n_enrolled_any_program: acc[o + A.enrolled], pct_enrolled_any_program: pct(A.enrolled),
      };
      acc.fill(0, o, o + NA);
    });
    return { cells: out, rowsInView: s.rowsInView };
  } catch (e) {
    // The scratch buffers are reused across calls: never leave them dirty.
    acc.fill(0);
    themeAcc.fill(0);
    throw e;
  }
}

// Every theme's customer-filed complaint count in each cell (what
// dominant_theme is the argmax of), for the parity harness's tie check.
export function cellThemeCounts(t: Territory, q: MapQuery): Map<string, Map<string, number>> {
  const res = resOf(q.resolution);
  const out = new Map<string, Map<string, number>>();
  for (const i of matchingRows(t, q, "cells")) {
    const hex = t.cellHex[res][t.h3[res][i] - 1];
    let m = out.get(hex);
    if (!m) { m = new Map(); out.set(hex, m); }
    const s = t.theme.csr.start;
    for (let k = s[i]; k < s[i + 1]; k++) {
      const name = t.theme.names[t.theme.code[k] - 1];
      m.set(name, (m.get(name) ?? 0) + t.theme.customer[k]);
    }
  }
  return out;
}

// ───────────────────────────── program cells ─────────────────────────────

// exec_map_program_cells.sql's output row.
export interface ProgramCellRow {
  h3_index: string; n_customers: number; n_eligible: number; n_enrolled: number; n_not_enrolled_eligible: number;
  pct_enrolled: number; pct_gap: number | null; centroid_lat: number; centroid_lon: number;
}

// The program's id and target segment (serving_program_reference_v1).
export interface ProgramRef { program_id: string; customer_segment: string | null }

export function programCells(t: Territory, q: MapQuery, program: ProgramRef): ProgramCellRow[] {
  const res = resOf(q.resolution);
  const premiseGrain = q.grain === "premise";
  const codes = t.h3[res];
  const view = inView(t, q.bounds);
  const attr = attributeFilter(t, q.filters);
  const pcode = t.program.codeOf.get(program.program_id) ?? -1;
  const seg = program.customer_segment?.toLowerCase() ?? null;
  // Which class codes are eligible (LOWER(class) = LOWER(segment)).
  const eligible = new Set<number>();
  if (seg !== null) t.catCode.customer_class.forEach((code, v) => { if (v.toLowerCase() === seg) eligible.add(code); });
  const enrolledFlag = premiseGrain ? PFLAG.premise_enrolled : PFLAG.customer_enrolled;
  const acc = new Map<number, { n: number; elig: number; enr: number; nee: number; lat: number; lon: number }>();
  const s = t.program.csr.start;
  for (let i = 0; i < t.rows; i++) {
    if (!view(i) || (attr && !attr(i))) continue;
    let enrolled = false;
    for (let k = s[i]; k < s[i + 1]; k++) {
      if (t.program.code[k] === pcode) { enrolled = (t.program.flags[k] & enrolledFlag) !== 0; break; }
    }
    const isElig = eligible.has(t.cat.customer_class[i]);
    let a = acc.get(codes[i]);
    if (!a) { a = { n: 0, elig: 0, enr: 0, nee: 0, lat: 0, lon: 0 }; acc.set(codes[i], a); }
    a.n++;
    if (isElig) a.elig++;
    if (enrolled) a.enr++;
    if (isElig && !enrolled) a.nee++;
    a.lat += t.lat[i];
    a.lon += t.lon[i];
  }
  // A program with no territory rows (pcode < 0) still has cells: nobody is
  // enrolled. The caller passes only programs dim_program has.
  return [...acc].map(([c, a]) => ({
    h3_index: t.cellHex[res][c - 1], n_customers: a.n, n_eligible: a.elig, n_enrolled: a.enr,
    n_not_enrolled_eligible: a.nee,
    pct_enrolled: roundRatio(a.enr, a.n, 100, 1),
    pct_gap: a.elig > 0 ? roundRatio(a.nee, a.elig, 100, 1) : null,
    centroid_lat: a.lat / a.n, centroid_lon: a.lon / a.n,
  }));
}

// ────────────────────────── active-outage cells ──────────────────────────

export interface ActiveOutageCellRow { h3_index: string; n_customers: number; n_currently_out: number; pct_currently_out: number }

// No filters, no cohort: the live layer counts everyone in view.
export function activeOutageCells(t: Territory, q: Pick<MapQuery, "bounds" | "resolution">): ActiveOutageCellRow[] {
  const res = resOf(q.resolution);
  const codes = t.h3[res];
  const view = inView(t, q.bounds);
  const acc = new Map<number, [number, number]>();
  for (let i = 0; i < t.rows; i++) {
    if (!view(i)) continue;
    let a = acc.get(codes[i]);
    if (!a) { a = [0, 0]; acc.set(codes[i], a); }
    a[0]++;
    if (t.flags[i] & FLAG.is_currently_out) a[1]++;
  }
  return [...acc].map(([c, [n, out]]) => ({
    h3_index: t.cellHex[res][c - 1], n_customers: n, n_currently_out: out, pct_currently_out: roundRatio(out, n, 100, 1),
  }));
}

// ───────────────────────────────── dots ──────────────────────────────────

// The rows a route counts. "cells" = exec_map_cells' population (theme
// focus includes premise-pinned at premise grain); "points" = /points'
// (theme focus is customer-filed at every grain, as fetchMapPoints filters;
// the cohort only dims dots there, so it doesn't filter).
export function matchingRows(t: Territory, q: MapQuery, route: "cells" | "points"): Int32Array {
  const view = inView(t, q.bounds);
  const attr = attributeFilter(t, q.filters);
  const themeCode = q.complaintTheme ? (t.theme.codeOf.get(q.complaintTheme) ?? -1) : 0;
  const premiseGrain = q.grain === "premise";
  const out: number[] = [];
  for (let i = 0; i < t.rows; i++) {
    if (!view(i) || (attr && !attr(i))) continue;
    if (themeCode !== 0) {
      const te = themeCode > 0 ? themeEntry(t, i, themeCode) : -1;
      if (te < 0) continue;
      const filed = t.theme.customer[te] > 0;
      if (!filed && !(route === "cells" && premiseGrain && t.theme.premise[te] > 0)) continue;
    }
    if (route === "cells" && q.cohort && !q.cohort[i]) continue;
    out.push(i);
  }
  return Int32Array.from(out);
}

// Every dot /points would return (before its LIMIT).
export function dotRows(t: Territory, q: MapQuery): Int32Array {
  return matchingRows(t, q, "points");
}

// Per-dot program adoption (buildProgramAdoption): is_enrolled is the
// customer's (enrolment is a customer relationship), has_der the premise's.
export function programAdoption(t: Territory, row: number, programId: string): { is_enrolled: boolean; has_der: boolean } {
  const pcode = t.program.codeOf.get(programId) ?? -1;
  const s = t.program.csr.start;
  for (let k = s[row]; k < s[row + 1]; k++) {
    if (t.program.code[k] === pcode) {
      const f = t.program.flags[k];
      return { is_enrolled: (f & PFLAG.customer_enrolled) !== 0, has_der: (f & PFLAG.has_der) !== 0 };
    }
  }
  return { is_enrolled: false, has_der: false };
}

// The live-outage dots in view: one per still-out impact (exec_active_outage_points, before its LIMIT).
export function activeOutageRows(t: Territory, b: Bounds): { row: number; impact: number }[] {
  const view = inView(t, b);
  const out: { row: number; impact: number }[] = [];
  const s = t.outage.csr.start;
  for (let i = 0; i < t.rows; i++) {
    if (s[i] === s[i + 1] || !view(i)) continue;
    for (let k = s[i]; k < s[i + 1]; k++) out.push({ row: i, impact: k });
  }
  return out;
}

export const outageFlag = (t: Territory, impact: number, f: (typeof OUTAGE_FLAGS)[number]) =>
  ((t.outage.t.cols.flags as Uint8Array)[impact] & OFLAG[f]) !== 0;
