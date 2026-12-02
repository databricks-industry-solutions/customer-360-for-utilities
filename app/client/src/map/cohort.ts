// Cohorts as territory row masks.
//
// The focus set stays authoritative in Delta (app_focus_set: Genie, /group
// and /focus/summary read it). The worker also holds the cohort as a mask over
// the territory's rows, computed here from the same definer the client sends
// to /api/focus/set, so the map redraws the instant a cohort is chosen:
// - rows: a box or lasso over territory dots (the drawn premises);
// - hexes: a clicked cell, or a box or lasso over the cells;
// - filters: attribute filters;
// - bits: rows the server read back from the written focus set (a Genie or
//   SQL cohort, which only the warehouse can evaluate).
//
// `spread` mirrors focusPlugin's grain rule: the server writes premise_id
// NULL, so the cohort holds every premise of its customers (customer
// grain), or the premises themselves (premise_id set).
import type { Filters, Territory } from "./aggregate";
import { attributeFilter } from "./aggregate";

export type CohortSpec =
  | { kind: "rows"; rows: Uint32Array; spread: boolean }
  | { kind: "hexes"; resolution: number; cells: string[]; spread: boolean }
  | { kind: "filters"; filters: Filters }
  | { kind: "bits"; bits: Uint8Array };

export interface CohortCounts { locations: number; customers: number }

// focusPlugin's grain rule, the one place both sides read it: whether a
// definer's cohort spreads to every premise of its customers (premise_id NULL
// in app_focus_set) at this grain. Hexes spread only at Customer grain; drawn
// premises (rows, or their account numbers) at every grain but Premise.
export function cohortSpreads(kind: "hexes" | "rows", grain: string | null | undefined): boolean {
  return kind === "hexes" ? grain === "customer" : grain !== "premise";
}

const cellCodes = new WeakMap<Territory, Map<number, Map<string, number>>>();

function cellCode(t: Territory, res: number, hex: string): number {
  let byRes = cellCodes.get(t);
  if (!byRes) { byRes = new Map(); cellCodes.set(t, byRes); }
  let m = byRes.get(res);
  if (!m) {
    m = new Map((t.cellHex[res] ?? []).map((h, k) => [h, k + 1]));
    byRes.set(res, m);
  }
  return m.get(hex.toLowerCase()) ?? 0;
}

// Every premise of a customer with a premise in the mask (in place).
function spreadToCustomers(t: Territory, mask: Uint8Array): void {
  const shared = t.sharedCustomer;
  const hit = new Set<number>();
  for (let i = 0; i < t.rows; i++) if (mask[i] && shared[i] >= 0) hit.add(shared[i]);
  if (hit.size === 0) return;
  for (let i = 0; i < t.rows; i++) if (shared[i] >= 0 && hit.has(shared[i])) mask[i] = 1;
}

export function cohortMask(t: Territory, spec: CohortSpec): Uint8Array {
  const mask = new Uint8Array(t.rows);
  switch (spec.kind) {
    case "rows":
      for (const r of spec.rows) {
        if (r >= t.rows) throw new Error(`cohort row ${r} is outside the territory (${t.rows} rows)`);
        mask[r] = 1;
      }
      if (spec.spread) spreadToCustomers(t, mask);
      break;
    case "hexes": {
      const codes = t.h3[spec.resolution];
      if (!codes) throw new Error(`no h3 resolution ${spec.resolution} in the territory`);
      const want = new Set(spec.cells.map((c) => cellCode(t, spec.resolution, c)).filter((c) => c > 0));
      for (let i = 0; i < t.rows; i++) if (want.has(codes[i])) mask[i] = 1;
      if (spec.spread) spreadToCustomers(t, mask);
      break;
    }
    case "filters": {
      // Attribute filters are customer attributes, which every premise of a
      // customer carries, so the matching rows are already the whole set.
      const f = attributeFilter(t, spec.filters);
      if (!f) throw new Error("an attribute cohort needs at least one filter");
      for (let i = 0; i < t.rows; i++) if (f(i)) mask[i] = 1;
      break;
    }
    case "bits": {
      const rows = bitsToRows(spec.bits, t.rows);
      if (!rows) throw new Error(`cohort bits (${spec.bits.length} bytes) aren't a bitset over the territory's ${t.rows} rows`);
      for (const r of rows) mask[r] = 1;
      break;
    }
  }
  return mask;
}

// The cohort's premises, and its customers (each once), as /focus/summary
// counts them over the same universe (the territory is one row per current
// premise).
export function cohortCounts(t: Territory, mask: Uint8Array): CohortCounts {
  let locations = 0, single = 0;
  const shared = new Set<number>();
  for (let i = 0; i < t.rows; i++) {
    if (!mask[i]) continue;
    locations++;
    const s = t.sharedCustomer[i];
    if (s < 0) single++; else shared.add(s);
  }
  return { locations, customers: single + shared.size };
}

// ── Rows on the wire: a bitset over the territory's rows (bit i of byte i>>3,
// least significant first), base64. 500k premises are 62.5 KB before base64,
// whatever the selection. Shared with focusPlugin.

export function rowsToBits(rows: ArrayLike<number>, n: number): Uint8Array {
  const bits = new Uint8Array(Math.ceil(n / 8));
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    if (!Number.isInteger(r) || r < 0 || r >= n) throw new Error(`row ${r} is outside [0, ${n})`);
    bits[r >> 3] |= 1 << (r & 7);
  }
  return bits;
}

export function bitsToBase64(bits: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bits.length; i += CHUNK) s += String.fromCharCode(...bits.subarray(i, i + CHUNK));
  return btoa(s);
}

export function base64ToBits(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// The set rows of a bitset over n rows; null when it isn't one (wrong size, or
// a bit set past the last row).
export function bitsToRows(bits: Uint8Array, n: number): number[] | null {
  if (bits.length !== Math.ceil(n / 8)) return null;
  const rows: number[] = [];
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i];
    if (b === 0) continue;
    for (let j = 0; j < 8; j++) {
      if (!(b & (1 << j))) continue;
      const r = (i << 3) + j;
      if (r >= n) return null;
      rows.push(r);
    }
  }
  return rows;
}
