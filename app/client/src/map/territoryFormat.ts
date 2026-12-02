// The map territory's binary format.
//
// The server encodes the territory once per data build; the browser's
// territory worker, the unit tests and the offline scale check
// decode it with the same code. Pure: no DOM, no Node APIs.
//
// Layout (little-endian):
//   0  "C3TR"                     magic
//   4  u32 H                      header length in bytes
//   8  header                     UTF-8 JSON (TerritoryHeader)
//   …  zero padding to a multiple of 8
//   D  data                       every column buffer, each starting at a
//                                 multiple of 8 from D (so typed-array views
//                                 need no copy)
//
// A table is a set of equal-length columns. Integer columns use the smallest
// unsigned type that holds their values (or i32), with an optional null bitmap
// (bit i set = row i is null; the stored value is 0). f32/f64 columns use NaN
// for null. "code" columns are 1-based indexes into a string dictionary in
// the header, 0 = null. Quantized columns are u16/u32 over [min, max].
//
// Lossless transforms, for compression (the payload is gzip/brotli'd whole):
//   "delta"   unsigned ints: x[i] - x[i-1] modulo 2^bits (x[-1] = 0), for
//             columns that mostly rise along the rows (sorted row numbers,
//             H3 codes, latitude within a cell);
//   "shuffle" multi-byte types: byte k of every value, then byte k+1, … so
//             the slowly varying high bytes compress on their own.
// They apply in the listed order on encode and in reverse on decode; a
// transformed column decodes to a fresh array instead of a view.

export const TERRITORY_MAGIC = "C3TR";
export const TERRITORY_FORMAT = 1;

export type NumType = "u8" | "u16" | "u32" | "i32" | "f32" | "f64" | "u64";

export interface ColumnDesc {
  name: string;
  type: NumType;
  offset: number;          // bytes from the data start
  // Bytes from the data start of the null bitmap (ceil(rows / 8) bytes).
  nulls?: number;
  // Dictionary name in header.dicts: the column holds 1-based codes, 0 = null.
  dict?: string;
  // Quantized float: value = min + q * (max - min) / (2^bits - 1).
  quant?: { min: number; max: number };
  transforms?: Transform[];
}

export type Transform = "delta" | "shuffle";

export interface TableDesc {
  rows: number;
  columns: ColumnDesc[];
}

export interface TerritoryHeader {
  format: number;
  source_version: string;
  built_at: string | null;
  // Bounding box of the premises (degrees).
  bbox: { south: number; north: number; west: number; east: number };
  dicts: Record<string, string[]>;
  tables: Record<string, TableDesc>;
}

const BYTES: Record<NumType, number> = { u8: 1, u16: 2, u32: 4, i32: 4, f32: 4, f64: 8, u64: 8 };

export type TypedColumn =
  | Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array | BigUint64Array;

// ─────────────────────────────── encoding ────────────────────────────────

export interface ColumnInput {
  name: string;
  type: NumType;
  data: TypedColumn;
  nulls?: Uint8Array;
  dict?: string;
  quant?: { min: number; max: number };
  transforms?: Transform[];
}

const UNSIGNED: NumType[] = ["u8", "u16", "u32"];

function applyTransforms(c: ColumnInput): Uint8Array {
  let data = c.data;
  let bytes: Uint8Array | null = null;
  for (const t of c.transforms ?? []) {
    if (bytes) throw new Error(`${c.name}: shuffle must be the last transform`);
    if (t === "delta") {
      if (!UNSIGNED.includes(c.type)) throw new Error(`${c.name}: delta needs an unsigned type`);
      const src = data as Uint8Array | Uint16Array | Uint32Array;
      const out = allocInt(c.type, src.length) as Uint8Array | Uint16Array | Uint32Array;
      let prev = 0;
      // Typed-array stores wrap modulo 2^bits.
      for (let i = 0; i < src.length; i++) { out[i] = src[i] - prev; prev = src[i]; }
      data = out;
    } else {
      const w = BYTES[c.type];
      const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const n = data.length;
      bytes = new Uint8Array(raw.length);
      for (let k = 0; k < w; k++) for (let i = 0; i < n; i++) bytes[k * n + i] = raw[i * w + k];
    }
  }
  return bytes ?? new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

const align8 = (n: number) => (n + 7) & ~7;

export function encodeTerritory(
  meta: Omit<TerritoryHeader, "format" | "tables">,
  tables: Record<string, { rows: number; columns: ColumnInput[] }>,
): Uint8Array {
  // Lay out the data region first so the header can carry the offsets.
  let size = 0;
  const descs: Record<string, TableDesc> = {};
  const parts: { offset: number; bytes: Uint8Array }[] = [];
  for (const [tname, t] of Object.entries(tables)) {
    const cols: ColumnDesc[] = [];
    for (const c of t.columns) {
      if (c.data.length !== t.rows) throw new Error(`${tname}.${c.name}: ${c.data.length} values for ${t.rows} rows`);
      if (BYTES[c.type] !== c.data.BYTES_PER_ELEMENT) throw new Error(`${tname}.${c.name}: data is not ${c.type}`);
      const d: ColumnDesc = { name: c.name, type: c.type, offset: size };
      parts.push({ offset: size, bytes: applyTransforms(c) });
      size = align8(size + c.data.byteLength);
      if (c.transforms?.length) d.transforms = c.transforms;
      if (c.nulls) {
        if (c.nulls.length !== Math.ceil(t.rows / 8)) throw new Error(`${tname}.${c.name}: bad null bitmap`);
        d.nulls = size;
        parts.push({ offset: size, bytes: c.nulls });
        size = align8(size + c.nulls.length);
      }
      if (c.dict) {
        if (!meta.dicts[c.dict]) throw new Error(`${tname}.${c.name}: no dictionary ${c.dict}`);
        d.dict = c.dict;
      }
      if (c.quant) d.quant = c.quant;
      cols.push(d);
    }
    descs[tname] = { rows: t.rows, columns: cols };
  }
  const header: TerritoryHeader = { format: TERRITORY_FORMAT, ...meta, tables: descs };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const dataStart = align8(8 + json.length);
  const out = new Uint8Array(dataStart + size);
  for (let i = 0; i < 4; i++) out[i] = TERRITORY_MAGIC.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, json.length, true);
  out.set(json, 8);
  for (const p of parts) out.set(p.bytes, dataStart + p.offset);
  return out;
}

// The smallest integer type for these values (nulls excluded).
export function intType(min: number, max: number): NumType {
  if (!Number.isInteger(min) || !Number.isInteger(max)) throw new Error(`not integers: ${min}..${max}`);
  if (min >= 0) {
    if (max <= 0xff) return "u8";
    if (max <= 0xffff) return "u16";
    if (max <= 0xffffffff) return "u32";
  } else if (min >= -0x80000000 && max <= 0x7fffffff) {
    return "i32";
  }
  throw new Error(`integers out of range: ${min}..${max}`);
}

export function allocInt(type: NumType, n: number): TypedColumn {
  switch (type) {
    case "u8": return new Uint8Array(n);
    case "u16": return new Uint16Array(n);
    case "u32": return new Uint32Array(n);
    case "i32": return new Int32Array(n);
    default: throw new Error(`not an integer type: ${type}`);
  }
}

// An integer column from values (null allowed), in the smallest type.
export function intColumn(name: string, values: ArrayLike<number | null>): ColumnInput {
  let min = Infinity, max = -Infinity, anyNull = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null) { anyNull = true; continue; }
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (min === Infinity) { min = 0; max = 0; }
  const type = intType(min, max);
  const data = allocInt(type, values.length);
  const nulls = anyNull ? new Uint8Array(Math.ceil(values.length / 8)) : undefined;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null) nulls![i >> 3] |= 1 << (i & 7);
    else data[i] = v;
  }
  return { name, type, data, ...(nulls ? { nulls } : {}) };
}

// Index columns (row numbers, dictionary codes) sized by their largest value.
export function indexColumn(name: string, values: ArrayLike<number>, maxValue: number, dict?: string): ColumnInput {
  const type = intType(0, Math.max(0, maxValue));
  const data = allocInt(type, values.length);
  for (let i = 0; i < values.length; i++) data[i] = values[i];
  return { name, type, data, ...(dict ? { dict } : {}) };
}

// Metres per degree of latitude (and of longitude at the equator).
export const M_PER_DEG = 111_320;

// Quantize lat/lon over the bbox: u16 when the worst-case error stays under
// maxErrorM at this extent, else u32. Returns the worst-case error too.
export function quantize(
  name: string, values: Float64Array, min: number, max: number, mPerDeg: number, maxErrorM = 1,
): { column: ColumnInput; errorM: number } {
  const span = Math.max(max - min, 1e-9);
  const err16 = (span / 0xffff / 2) * mPerDeg;
  const bits = err16 < maxErrorM ? 16 : 32;
  const steps = bits === 16 ? 0xffff : 0xffffffff;
  const data = bits === 16 ? new Uint16Array(values.length) : new Uint32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    data[i] = Math.round(((values[i] - min) / span) * steps);
  }
  return {
    column: { name, type: bits === 16 ? "u16" : "u32", data, quant: { min, max: min + span } },
    errorM: (span / steps / 2) * mPerDeg,
  };
}

// ─────────────────────────────── decoding ────────────────────────────────

export interface DecodedTable {
  rows: number;
  cols: Record<string, TypedColumn>;
  // Null bitmaps, for the columns that have one.
  nulls: Record<string, Uint8Array>;
  desc: Record<string, ColumnDesc>;
}

export interface DecodedTerritory {
  header: TerritoryHeader;
  tables: Record<string, DecodedTable>;
}

// Row i's bit in a null bitmap (undefined = the column has no nulls).
export const nullBit = (bits: Uint8Array | undefined, i: number): boolean =>
  bits !== undefined && (bits[i >> 3] & (1 << (i & 7))) !== 0;

export function isNull(t: DecodedTable, col: string, i: number): boolean {
  return nullBit(t.nulls[col], i);
}

// Typed-array views over `buf` (no copy), so `buf` must stay alive.
export function decodeTerritory(buf: ArrayBuffer | Uint8Array): DecodedTerritory {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  // A view must start at a multiple of 8 for f64/u64 columns.
  const u8 = bytes.byteOffset % 8 === 0 ? bytes : bytes.slice();
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic !== TERRITORY_MAGIC) throw new Error("not a territory payload");
  const hlen = new DataView(u8.buffer, u8.byteOffset, 8).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + hlen))) as TerritoryHeader;
  if (header.format !== TERRITORY_FORMAT) throw new Error(`territory format ${header.format}, expected ${TERRITORY_FORMAT}`);
  const base = u8.byteOffset + align8(8 + hlen);
  const ab = u8.buffer as ArrayBuffer;
  const tables: Record<string, DecodedTable> = {};
  for (const [tname, t] of Object.entries(header.tables)) {
    const cols: Record<string, TypedColumn> = {};
    const nulls: Record<string, Uint8Array> = {};
    const desc: Record<string, ColumnDesc> = {};
    for (const c of t.columns) {
      const at = base + c.offset;
      if (at + t.rows * BYTES[c.type] > ab.byteLength) throw new Error(`${tname}.${c.name}: truncated`);
      cols[c.name] = c.transforms?.length ? untransform(c, ab, at, t.rows) : view(c.type, ab, at, t.rows);
      if (c.nulls !== undefined) nulls[c.name] = new Uint8Array(ab, base + c.nulls, Math.ceil(t.rows / 8));
      desc[c.name] = c;
    }
    tables[tname] = { rows: t.rows, cols, nulls, desc };
  }
  return { header, tables };
}

function view(type: NumType, ab: ArrayBuffer, at: number, n: number): TypedColumn {
  switch (type) {
    case "u8": return new Uint8Array(ab, at, n);
    case "u16": return new Uint16Array(ab, at, n);
    case "u32": return new Uint32Array(ab, at, n);
    case "i32": return new Int32Array(ab, at, n);
    case "f32": return new Float32Array(ab, at, n);
    case "f64": return new Float64Array(ab, at, n);
    case "u64": return new BigUint64Array(ab, at, n);
  }
}

function untransform(c: ColumnDesc, ab: ArrayBuffer, at: number, n: number): TypedColumn {
  const w = BYTES[c.type];
  let out: TypedColumn;
  const ts = c.transforms!;
  if (ts[ts.length - 1] === "shuffle") {
    const src = new Uint8Array(ab, at, n * w);
    const raw = new Uint8Array(n * w);
    for (let k = 0; k < w; k++) for (let i = 0; i < n; i++) raw[i * w + k] = src[k * n + i];
    out = view(c.type, raw.buffer as ArrayBuffer, 0, n);
  } else {
    out = view(c.type, ab, at, n).slice() as TypedColumn;
  }
  if (ts.includes("delta")) {
    const a = out as Uint8Array | Uint16Array | Uint32Array;
    for (let i = 1; i < n; i++) a[i] = a[i] + a[i - 1];
  }
  return out;
}

// A quantized column back to degrees.
export function dequantize(t: DecodedTable, col: string): Float64Array {
  const d = t.desc[col];
  if (!d?.quant) throw new Error(`${col} is not quantized`);
  const src = t.cols[col] as Uint16Array | Uint32Array;
  const steps = d.type === "u16" ? 0xffff : 0xffffffff;
  const k = (d.quant.max - d.quant.min) / steps;
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = d.quant.min + src[i] * k;
  return out;
}

// A code column's value at row i (null for code 0).
export function codeValue(dt: DecodedTerritory, t: DecodedTable, col: string, i: number): string | null {
  const code = (t.cols[col] as Uint8Array | Uint16Array | Uint32Array)[i];
  if (!code) return null;
  return dt.header.dicts[t.desc[col].dict!][code - 1];
}

// H3 cell ids as the hex strings h3_h3tostring() prints.
export function h3Hex(cell: bigint): string {
  return cell.toString(16);
}
