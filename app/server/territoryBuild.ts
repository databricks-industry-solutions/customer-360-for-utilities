// Builds the map territory payload from serving_map_*_v1 rows.
// Source-agnostic: the territory endpoint feeds it Postgres rows (node-pg types), the offline scale check feeds it
// warehouse rows (every value a string). Memory stays near the encoded size:
// H3 cells become dictionary codes as rows arrive, every column (child tables
// included) is a typed array, and no per-row objects are kept.
import {
  type ColumnInput, type Transform, encodeTerritory, indexColumn, intColumn, quantize, M_PER_DEG,
} from "../client/src/map/territoryFormat";
import {
  H3_RES, OUTAGE_CODES, OUTAGE_FLAGS, PREMISE_CATEGORIES, PREMISE_FLAGS, PREMISE_INTS, PROGRAM_FLAGS,
  PREMISE_FLAGS_COL, PREMISE_LAT, PREMISE_LON, PREMISE_P_COMPLAINT,
  T_OUTAGE, T_PREMISE, T_PROGRAM, T_SHARED, T_THEME, h3Col, h3Table,
} from "../client/src/map/territorySchema";

type Raw = Record<string, unknown>;

const bool = (v: unknown) => v === true || v === "true";
function num(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${String(v)}`);
  return n;
}
function int(v: unknown, what: string): number | null {
  const n = num(v);
  if (n != null && (!Number.isInteger(n) || n < -0x80000000 || n > 0x7fffffff)) throw new Error(`${what}: not an int32: ${n}`);
  return n;
}
function epochMs(v: unknown): number {
  if (v == null || v === "") return NaN;
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(String(v));
  if (!Number.isFinite(t)) throw new Error(`not a timestamp: ${String(v)}`);
  return t;
}
function big(v: unknown, what: string): bigint {
  if (v == null || v === "") throw new Error(`${what} is null`);
  return BigInt(v as string | number | bigint);
}
const cmpBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

// String dictionary, codes 1-based in first-seen order.
class Dict {
  private map = new Map<string, number>();
  readonly values: string[] = [];
  code(v: unknown): number {
    if (v == null) return 0;
    const s = String(v);
    let c = this.map.get(s);
    if (c === undefined) { this.values.push(s); c = this.values.length; this.map.set(s, c); }
    return c;
  }
}

// H3 dictionary keyed by the cell's decimal string, codes 1-based.
class CellDict {
  private map = new Map<string, number>();
  readonly cells: bigint[] = [];
  code(v: unknown, what: string): number {
    const key = String(big(v, what));
    let c = this.map.get(key);
    if (c === undefined) { this.cells.push(BigInt(key)); c = this.cells.length; this.map.set(key, c); }
    return c;
  }
}

// A growable typed array.
class Grow<A extends Int32Array | Uint8Array | Uint16Array | Float64Array | BigInt64Array> {
  private a: A;
  length = 0;
  constructor(private readonly make: (n: number) => A) { this.a = make(1024); }
  push(v: A[number]) {
    if (this.length === this.a.length) { const b = this.make(this.a.length * 2); b.set(this.a as never); this.a = b; }
    (this.a as { [i: number]: A[number] })[this.length++] = v;
  }
  get(i: number): A[number] { return this.a[i]; }
}

// Nullable int32 values in a growable column.
class GrowInts {
  readonly v = new Grow((n) => new Int32Array(n));
  readonly isNull = new Grow((n) => new Uint8Array(n));
  push(x: number | null) { this.v.push(x ?? 0); this.isNull.push(x == null ? 1 : 0); }
  get(i: number): number | null { return this.isNull.get(i) ? null : this.v.get(i); }
}

// Nullable int32 values in a fixed column.
class Ints {
  readonly v: Int32Array;
  readonly isNull: Uint8Array;
  constructor(n: number) { this.v = new Int32Array(n); this.isNull = new Uint8Array(n); }
  set(i: number, x: number | null) { if (x == null) this.isNull[i] = 1; else this.v[i] = x; }
  get(i: number): number | null { return this.isNull[i] ? null : this.v[i]; }
}

// Pull values through a row order into an array the encoders take.
function gather<T>(order: ArrayLike<number>, get: (i: number) => T): T[] {
  const out: T[] = new Array(order.length);
  for (let j = 0; j < order.length; j++) out[j] = get(order[j]);
  return out;
}

// Shuffle multi-byte columns (high bytes compress apart); delta rising ones.
function withTransforms(c: ColumnInput, rising = false): ColumnInput {
  const t: Transform[] = [];
  if (rising && (c.type === "u8" || c.type === "u16" || c.type === "u32")) t.push("delta");
  if (c.data.BYTES_PER_ELEMENT > 1) t.push("shuffle");
  return t.length ? { ...c, transforms: t } : c;
}

export interface BuiltTerritory {
  payload: Uint8Array;
  // premise_id by payload row (for POST /api/map/rows).
  premiseIds: BigInt64Array;
  // premise_id → payload row, or -1 (for POST /api/map/find).
  rowOf: (premiseId: bigint) => number;
  // Per H3 resolution: each payload row's cell code (1-based) and the cells by
  // code - 1 (for writing a drawn cohort as cells, focusRows.ts).
  h3: { res: number; codes: Uint32Array; cells: BigInt64Array }[];
  rows: number;
  latErrorM: number;
  lonErrorM: number;
}

// premise_id → payload row by binary search, or -1. A module-level factory so
// the cached lookup holds only these two arrays, not finish()'s scope (the
// builder's staging arrays).
function premiseRowLookup(sortedIds: BigInt64Array, rowOfSorted: Uint32Array): (pid: bigint) => number {
  return (pid) => {
    let lo = 0, hi = sortedIds.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sortedIds[mid] === pid) return rowOfSorted[mid];
      if (sortedIds[mid] < pid) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  };
}

export class TerritoryBuilder {
  private n = 0;
  private readonly premiseId: BigInt64Array;
  private readonly lat: Float64Array;
  private readonly lon: Float64Array;
  private readonly h3: Uint32Array[];
  private readonly h3Dicts = H3_RES.map(() => new CellDict());
  private readonly cats: Uint8Array[];
  private readonly catDicts = new Map<string, Dict>(PREMISE_CATEGORIES.map((c) => [c, new Dict()]));
  private readonly flags: Uint8Array;
  private readonly ints: Ints[];
  private readonly pComplaint: Float32Array;
  private readonly shared = new Map<string, bigint[]>(); // customer_id → premise_ids
  private readonly theme = {
    pid: new Grow((n) => new BigInt64Array(n)), code: new Grow((n) => new Uint16Array(n)),
    c: new GrowInts(), p: new GrowInts(), u: new GrowInts(),
  };
  private readonly themeDict = new Dict();
  private readonly program = {
    pid: new Grow((n) => new BigInt64Array(n)), code: new Grow((n) => new Uint16Array(n)), flags: new Grow((n) => new Uint8Array(n)),
  };
  private readonly programDict = new Dict();
  private readonly outage = {
    pid: new Grow((n) => new BigInt64Array(n)), cls: new Grow((n) => new Uint16Array(n)), flags: new Grow((n) => new Uint8Array(n)),
    since: new Grow((n) => new Float64Array(n)), etr: new Grow((n) => new Float64Array(n)), mins: new GrowInts(),
    codes: OUTAGE_CODES.map(() => new Grow((n) => new Int32Array(n))),
  };
  private readonly outageDicts = OUTAGE_CODES.map(() => new Dict());

  constructor(private readonly capacity: number) {
    this.premiseId = new BigInt64Array(capacity);
    this.lat = new Float64Array(capacity);
    this.lon = new Float64Array(capacity);
    this.h3 = H3_RES.map(() => new Uint32Array(capacity));
    this.cats = PREMISE_CATEGORIES.map(() => new Uint8Array(capacity));
    this.flags = new Uint8Array(capacity);
    this.ints = PREMISE_INTS.map(() => new Ints(capacity));
    this.pComplaint = new Float32Array(capacity);
  }

  get count() { return this.n; }

  addPremise(r: Raw): void {
    if (this.n >= this.capacity) throw new Error(`more premises than the ${this.capacity} counted`);
    const i = this.n++;
    this.premiseId[i] = big(r.premise_id, "premise_id");
    const lat = num(r.latitude), lon = num(r.longitude);
    if (lat == null || lon == null) throw new Error(`premise ${r.premise_id}: no position`);
    this.lat[i] = lat;
    this.lon[i] = lon;
    H3_RES.forEach((res, k) => { this.h3[k][i] = this.h3Dicts[k].code(r[`h3_res${res}`], `h3_res${res}`); });
    PREMISE_CATEGORIES.forEach((c, k) => {
      const code = this.catDicts.get(c)!.code(r[c]);
      if (code > 0xff) throw new Error(`${c}: more than 255 values`);
      this.cats[k][i] = code;
    });
    let f = 0;
    PREMISE_FLAGS.forEach((c, b) => { if (bool(r[c])) f |= 1 << b; });
    this.flags[i] = f;
    PREMISE_INTS.forEach((c, k) => this.ints[k].set(i, int(r[c], c)));
    const p = num(r.p_complaint_30d);
    this.pComplaint[i] = p == null ? NaN : p;
    // Only a customer with several territory premises needs its id kept.
    if ((num(r.customer_premise_count) ?? 1) > 1) this.addSharedCustomer(r);
  }

  // A premise of a customer holding more than one premise in the territory.
  private addSharedCustomer(r: Raw): void {
    const cid = String(r.customer_id);
    const list = this.shared.get(cid) ?? [];
    list.push(big(r.premise_id, "premise_id"));
    this.shared.set(cid, list);
  }

  addTheme(r: Raw): void {
    const t = this.theme;
    t.pid.push(big(r.premise_id, "premise_id"));
    t.code.push(this.code16(this.themeDict, r.sub_category, "sub_category"));
    t.c.push(int(r.complaints_customer, "complaints_customer"));
    t.p.push(int(r.complaints_premise, "complaints_premise"));
    t.u.push(int(r.complaints_unmapped, "complaints_unmapped"));
  }

  addProgram(r: Raw): void {
    let f = 0;
    PROGRAM_FLAGS.forEach((c, b) => { if (bool(r[c])) f |= 1 << b; });
    const p = this.program;
    p.pid.push(big(r.premise_id, "premise_id"));
    p.code.push(this.code16(this.programDict, r.program_id, "program_id"));
    p.flags.push(f);
  }

  addOutage(r: Raw): void {
    let f = 0;
    OUTAGE_FLAGS.forEach((c, b) => { if (bool(r[c])) f |= 1 << b; });
    const o = this.outage;
    o.pid.push(big(r.premise_id, "premise_id"));
    o.cls.push(this.catDicts.get("customer_class")!.code(r.customer_class));
    o.flags.push(f);
    o.since.push(epochMs(r.out_since));
    o.etr.push(epochMs(r.estimated_restoration_at));
    o.mins.push(int(r.minutes_out_so_far, "minutes_out_so_far"));
    OUTAGE_CODES.forEach((c, k) => o.codes[k].push(this.outageDicts[k].code(r[c])));
  }

  private code16(d: Dict, v: unknown, what: string): number {
    const c = d.code(v);
    if (c > 0xffff) throw new Error(`${what}: more than 65535 values`);
    return c;
  }

  finish(meta: { source_version: string; built_at: string | null }): BuiltTerritory {
    const n = this.n;
    if (n === 0) throw new Error("no premises");
    // H3 dictionaries in ascending cell order. Rows sort by the res-9 cell,
    // so res-9 codes rise along the rows; coarser codes mostly rise (each
    // resolution's cell is the point's own, not always its res-9 cell's
    // parent), which delta coding still compresses (losslessly either way).
    const remap = this.h3Dicts.map((d) => {
      const order = d.cells.map((_, k) => k).sort((a, b) => cmpBig(d.cells[a], d.cells[b]));
      const to = new Uint32Array(d.cells.length + 1);
      order.forEach((old, k) => { to[old + 1] = k + 1; });
      return { to, cells: order.map((k) => d.cells[k]) };
    });
    let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
    for (let i = 0; i < n; i++) {
      south = Math.min(south, this.lat[i]); north = Math.max(north, this.lat[i]);
      west = Math.min(west, this.lon[i]); east = Math.max(east, this.lon[i]);
    }
    // Rows sorted by (res-9 cell, latitude, premise_id): neighbours sit
    // together and latitude rises within a cell, which is what makes the
    // columns compress; the order is fixed for a build.
    const r9 = this.h3[H3_RES.length - 1], to9 = remap[H3_RES.length - 1].to;
    const ids = this.premiseId, latA = this.lat;
    const order = new Uint32Array(n).map((_, i) => i).sort((a, b) =>
      to9[r9[a]] - to9[r9[b]] || latA[a] - latA[b] || cmpBig(ids[a], ids[b]));
    const premiseIds = new BigInt64Array(n);
    for (let j = 0; j < n; j++) premiseIds[j] = ids[order[j]];

    // premise_id → payload row, by binary search over the ids in id order.
    const rowOfSorted = new Uint32Array(n).map((_, j) => j).sort((a, b) => cmpBig(premiseIds[a], premiseIds[b]));
    const sortedIds = new BigInt64Array(n);
    for (let k = 0; k < n; k++) sortedIds[k] = premiseIds[rowOfSorted[k]];
    for (let k = 1; k < n; k++) if (sortedIds[k] === sortedIds[k - 1]) throw new Error(`duplicate premise_id ${sortedIds[k]}`);
    const findRow = premiseRowLookup(sortedIds, rowOfSorted);
    const rowOf = (pid: bigint, what: string): number => {
      const r = findRow(pid);
      if (r < 0) throw new Error(`${what} row for premise ${pid} not in the territory`);
      return r;
    };

    const pick = <T extends { [k: number]: number; length: number }>(src: T, out: T) => { for (let j = 0; j < n; j++) out[j] = src[order[j]]; return out; };
    const cosLat = Math.cos((Math.max(Math.abs(south), Math.abs(north)) * Math.PI) / 180);
    const qLat = quantize(PREMISE_LAT, pick(this.lat, new Float64Array(n)), south, north, M_PER_DEG);
    const qLon = quantize(PREMISE_LON, pick(this.lon, new Float64Array(n)), west, east, M_PER_DEG * cosLat);

    const dicts: Record<string, string[]> = {};
    for (const [c, d] of this.catDicts) dicts[c] = d.values;
    dicts.theme = this.themeDict.values;
    dicts.program = this.programDict.values;
    OUTAGE_CODES.forEach((c, k) => { dicts[c] = this.outageDicts[k].values; });

    // Latitude rises within a cell; longitude stays within a cell's span, so
    // its deltas are small too.
    const premiseCols: ColumnInput[] = [withTransforms(qLat.column, true), withTransforms(qLon.column, true)];
    const h3: BuiltTerritory["h3"] = [];
    H3_RES.forEach((res, k) => {
      const codes = new Uint32Array(n);
      for (let j = 0; j < n; j++) codes[j] = remap[k].to[this.h3[k][order[j]]];
      h3.push({ res, codes, cells: BigInt64Array.from(remap[k].cells) });
      premiseCols.push(withTransforms(indexColumn(h3Col(res), codes, remap[k].cells.length), true));
    });
    PREMISE_CATEGORIES.forEach((c, k) => premiseCols.push({ name: c, type: "u8", data: pick(this.cats[k], new Uint8Array(n)), dict: c }));
    premiseCols.push({ name: PREMISE_FLAGS_COL, type: "u8", data: pick(this.flags, new Uint8Array(n)) });
    PREMISE_INTS.forEach((c, k) => premiseCols.push(withTransforms(intColumn(c, gather(order, (i) => this.ints[k].get(i))))));
    premiseCols.push(withTransforms({ name: PREMISE_P_COMPLAINT, type: "f32", data: pick(this.pComplaint, new Float32Array(n)) }));

    const tables: Record<string, { rows: number; columns: ColumnInput[] }> = { [T_PREMISE]: { rows: n, columns: premiseCols } };
    H3_RES.forEach((res, k) => {
      const cells = BigUint64Array.from(remap[k].cells, (c) => BigInt.asUintN(64, c));
      tables[h3Table(res)] = { rows: cells.length, columns: [withTransforms({ name: "cell", type: "u64", data: cells })] };
    });

    // Shared customers: only those with more than one territory premise.
    const shRows: number[] = [], shCust: number[] = [];
    let custIdx = 0;
    for (const pids of this.shared.values()) {
      if (pids.length < 2) continue;
      for (const p of pids) { shRows.push(rowOf(p, "shared customer")); shCust.push(custIdx); }
      custIdx++;
    }
    const shOrder = shRows.map((_, k) => k).sort((a, b) => shRows[a] - shRows[b]);
    tables[T_SHARED] = { rows: shRows.length, columns: [
      withTransforms(indexColumn("row", gather(shOrder, (k) => shRows[k]), n - 1), true),
      withTransforms(indexColumn("customer", gather(shOrder, (k) => shCust[k]), Math.max(0, custIdx - 1))),
    ] };

    // Child tables in (row, code) order.
    const childOrder = (pid: Grow<BigInt64Array>, code: Grow<Uint16Array> | null, what: string) => {
      const m = pid.length;
      const rows = new Uint32Array(m);
      for (let i = 0; i < m; i++) rows[i] = rowOf(pid.get(i), what);
      const ord = new Uint32Array(m).map((_, i) => i).sort((a, b) => rows[a] - rows[b] || (code ? code.get(a) - code.get(b) : 0));
      return { rows, ord };
    };

    const t = this.theme;
    const th = childOrder(t.pid, t.code, "theme");
    tables[T_THEME] = { rows: th.ord.length, columns: [
      withTransforms(indexColumn("row", gather(th.ord, (i) => th.rows[i]), n - 1), true),
      withTransforms(indexColumn("theme", gather(th.ord, (i) => t.code.get(i)), dicts.theme.length, "theme")),
      withTransforms(intColumn("complaints_customer", gather(th.ord, (i) => t.c.get(i)))),
      withTransforms(intColumn("complaints_premise", gather(th.ord, (i) => t.p.get(i)))),
      withTransforms(intColumn("complaints_unmapped", gather(th.ord, (i) => t.u.get(i)))),
    ] };

    const p = this.program;
    const pr = childOrder(p.pid, p.code, "program");
    tables[T_PROGRAM] = { rows: pr.ord.length, columns: [
      withTransforms(indexColumn("row", gather(pr.ord, (i) => pr.rows[i]), n - 1), true),
      withTransforms(indexColumn("program", gather(pr.ord, (i) => p.code.get(i)), dicts.program.length, "program")),
      { name: "flags", type: "u8", data: Uint8Array.from(gather(pr.ord, (i) => p.flags.get(i))) },
    ] };

    const o = this.outage;
    const ou = childOrder(o.pid, null, "outage");
    tables[T_OUTAGE] = { rows: ou.ord.length, columns: [
      withTransforms(indexColumn("row", gather(ou.ord, (i) => ou.rows[i]), n - 1), true),
      withTransforms(indexColumn("customer_class", gather(ou.ord, (i) => o.cls.get(i)), dicts.customer_class.length, "customer_class")),
      { name: "flags", type: "u8", data: Uint8Array.from(gather(ou.ord, (i) => o.flags.get(i))) },
      withTransforms({ name: "out_since", type: "f64", data: Float64Array.from(gather(ou.ord, (i) => o.since.get(i))) }),
      withTransforms({ name: "estimated_restoration_at", type: "f64", data: Float64Array.from(gather(ou.ord, (i) => o.etr.get(i))) }),
      withTransforms(intColumn("minutes_out_so_far", gather(ou.ord, (i) => o.mins.get(i)))),
      ...OUTAGE_CODES.map((c, k) => withTransforms(indexColumn(c, gather(ou.ord, (i) => o.codes[k].get(i)), dicts[c].length, c))),
    ] };

    const payload = encodeTerritory({ source_version: meta.source_version, built_at: meta.built_at, bbox: { south, north, west, east }, dicts }, tables);
    return { payload, premiseIds, rowOf: findRow, h3, rows: n, latErrorM: qLat.errorM, lonErrorM: qLon.errorM };
  }
}

export const SOURCE_COLUMNS = {
  premise: [
    "premise_id", "latitude", "longitude", ...H3_RES.map((r) => `h3_res${r}`),
    ...PREMISE_CATEGORIES, ...PREMISE_FLAGS, ...PREMISE_INTS, "p_complaint_30d",
    // customer_id is kept only for customers with more than one premise.
    "customer_id", "customer_premise_count",
  ],
  theme: ["premise_id", "sub_category", "complaints_customer", "complaints_premise", "complaints_unmapped"],
  program: ["premise_id", "program_id", ...PROGRAM_FLAGS],
  outage: [
    "premise_id", "customer_class", ...OUTAGE_FLAGS, "out_since", "estimated_restoration_at",
    "minutes_out_so_far", ...OUTAGE_CODES,
  ],
} as const;

export const SOURCE_TABLES = {
  premise: "serving_map_premise_v1",
  theme: "serving_map_premise_theme_v1",
  program: "serving_map_premise_program_v1",
  outage: "serving_map_active_outage_v1",
} as const;

// Compression, applied once per build (server/mapTerritory.ts). At 500k
// (scripts/perf/territory_scale.ts) gzip 9 costs ~8 s for
// ~2% over level 6; brotli 9 is the smaller of the two in ~0.5 s.
export const GZIP_LEVEL = 6;
export const BROTLI_QUALITY = 9;
