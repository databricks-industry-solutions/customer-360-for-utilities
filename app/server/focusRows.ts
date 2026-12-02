// A cohort as territory rows, to and from the warehouse.
//
// To: a box or lasso over territory dots sends its rows (a bitset, cohort.ts).
// Writing them as premise ids would be a 20-digit literal per premise, so the
// rows are covered by H3 cells first: a cell whose territory premises are all
// drawn becomes one `h3_resN = cell` term (the coarsest such cell), and only
// the premises left over are listed. The territory is one row per
// dim_premise_h3 ⋈ current bridge_account_premise premise, the population
// focusPlugin's hex definers join, so a covered cell selects exactly its rows.
//
// From: a Genie or SQL cohort, written by the warehouse, read back as the
// premises its rows cover and turned into the territory's rows.
import type { Territory } from "./mapTerritory";
import { rowsToBits } from "../client/src/map/cohort";

type Cover = Pick<Territory, "rows" | "premiseIds" | "h3">;

// A drawn area too detailed to write as one statement (each term is ~25 bytes
// of SQL; this keeps the statement under ~1.5 MB).
export const MAX_COVER_TERMS = 60_000;

export interface CohortCover {
  // h3 resolution → cells, coarsest first.
  cells: { res: number; cells: bigint[] }[];
  premiseIds: bigint[];
  rows: number;
  terms: number;
}

const totals = new WeakMap<Cover, Uint32Array[]>();

// Territory premises per cell, per resolution.
function cellTotals(c: Cover): Uint32Array[] {
  let t = totals.get(c);
  if (!t) {
    t = c.h3.map(({ codes, cells }) => {
      const n = new Uint32Array(cells.length + 1);
      for (let i = 0; i < codes.length; i++) n[codes[i]]++;
      return n;
    });
    totals.set(c, t);
  }
  return t;
}

// cells: false lists every premise (no cell terms): exact on any population,
// for when the build's own premises can't be read (cohort writes during a
// serving sync, focusPlugin).
export function coverRows(c: Cover, rows: number[], opts: { cells?: boolean } = {}): CohortCover {
  const levels = (opts.cells === false ? [] : c.h3.map((l, k) => ({ ...l, k }))).sort((a, b) => a.res - b.res);
  const tot = cellTotals(c);
  const picked = levels.map((l) => new Uint32Array(l.cells.length + 1));
  for (const r of rows) for (let j = 0; j < levels.length; j++) picked[j][levels[j].codes[r]]++;
  const out = levels.map((l) => ({ res: l.res, set: new Set<number>() }));
  const premiseIds: bigint[] = [];
  for (const r of rows) {
    let covered = false;
    for (let j = 0; j < levels.length && !covered; j++) {
      const code = levels[j].codes[r];
      if (code > 0 && picked[j][code] === tot[levels[j].k][code]) { out[j].set.add(code); covered = true; }
    }
    if (!covered) premiseIds.push(c.premiseIds[r]);
  }
  const cells = out
    .map((o, j) => ({ res: o.res, cells: [...o.set].sort((a, b) => a - b).map((code) => levels[j].cells[code - 1]) }))
    .filter((o) => o.cells.length > 0);
  const terms = cells.reduce((s, o) => s + o.cells.length, 0) + premiseIds.length;
  return { cells, premiseIds, rows: rows.length, terms };
}

// The cover as a predicate over dim_premise_h3 (aliased `alias`). Every value
// is a bigint from the territory build, so the literals are safe to inline.
export function coverSql(cover: CohortCover, alias = "h3"): string {
  const terms: string[] = [];
  for (const { res, cells } of cover.cells) {
    if (!Number.isInteger(res) || res < 5 || res > 9) throw new Error(`bad h3 resolution ${res}`);
    terms.push(`${alias}.h3_res${res} IN (${cells.map(String).join(",")})`);
  }
  if (cover.premiseIds.length > 0) terms.push(`${alias}.premise_id IN (${cover.premiseIds.map(String).join(",")})`);
  return terms.length > 0 ? `(${terms.join("\n   OR ")})` : "FALSE";
}

// premise_ids → the territory's rows (a bitset over them), and how many ids it
// doesn't hold (none, unless the build and the warehouse disagree).
export function premiseIdsToBits(c: Pick<Territory, "rows" | "rowOf">, ids: Iterable<unknown>): { bits: Uint8Array; missing: number; rows: number } {
  const rows = new Set<number>();
  let missing = 0;
  for (const v of ids) {
    if (v === null || v === undefined) continue;
    let r = -1;
    try { r = c.rowOf(BigInt(String(v))); } catch { /* not an integer */ }
    if (r < 0) missing++; else rows.add(r);
  }
  return { bits: rowsToBits([...rows], c.rows), missing, rows: rows.size };
}
