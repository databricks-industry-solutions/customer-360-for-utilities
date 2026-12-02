// Map parity: against a running app, load the
// territory (GET /api/map/territory), compute each case with
// client/src/map/aggregate.ts, and diff it field by field against the
// warehouse routes the browser uses today. Exits 1 on any difference.
//
//   app/node_modules/.bin/tsx app/scripts/map-parity.ts --url https://<app> --profile <p> --schema <catalog.schema> [--out <json>] [--quick] [--cohorts-only]
//   (--seed-difference: a self-test that must exit 1)
//
// The matrix: viewports at z8, z10 and z12 around three centres; every
// layer × both grains unfiltered at every viewport; at the central z10
// viewport each filter alone, a combination, each complaint theme, each
// program, a box cohort and an attribute cohort; the live-outage cells; and
// the dots (every in-view premise vs /points with no sampling).
//
// Allowed differences (anything else fails):
// - avg_complaint_risk_pct: ±0.1 only where 100 × AVG(p) sits within 1e-6 of
//   a rounding boundary (Spark's float sum order isn't fixed);
// - dominant_theme: any theme tied for the most complaints (the SQL's
//   ROW_NUMBER tie-break is arbitrary);
// - centroid_lat / centroid_lon: 1e-5° (positions are quantized, ~0.2 m).
// Viewport edges are nudged so no premise lies within 1 m of one: the
// territory's positions are quantized, the warehouse's exact.
//
// Auth is the Databricks CLI's (`databricks auth token`), as map_latency.py.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import {
  type Bounds, type Filters, type Grain, type MapQuery, type Territory,
  activeOutageCells, cellThemeCounts, cells, dotRows, matchingRows, prepareTerritory, programCells,
} from "../client/src/map/aggregate";
import { M_PER_DEG } from "../client/src/map/territoryFormat";
import { DOT_CODES, DOT_NUMS, dotCode, dotFlag, territoryDots } from "../client/src/map/dots";
import { h3ResolutionForZoom, viewportBounds as viewport } from "../client/src/map/viewport";
import { type CohortSpec, base64ToBits, bitsToBase64, cohortCounts, cohortMask, cohortSpreads, rowsToBits } from "../client/src/map/cohort";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  if (i > 0) return process.argv[i + 1];
  if (d === undefined) throw new Error(`--${k} is required`);
  return d;
};
const base = arg("url").replace(/\/$/, "");
const profile = arg("profile");
const outFile = arg("out", "");
const quick = process.argv.includes("--quick");
// Only the cohort cases.
const cohortsOnly = process.argv.includes("--cohorts-only");
// The UC schema the app reads (catalog.schema), for the sql cohort case
// (skipped without it).
const catalogSchema = arg("schema", "");
const cohortCounted: { case: string; locations: number; customers: number }[] = [];
// Self-test: compute the local side of every cells case at the other grain,
// which must produce differences (proves the comparison can fail).
const seedDifference = process.argv.includes("--seed-difference");

let token = "";
let tokenAt = 0;
function auth(): string {
  if (!token || Date.now() - tokenAt > 30 * 60_000) {
    token = JSON.parse(execFileSync("databricks", ["auth", "token", "-p", profile, "-o", "json"], { encoding: "utf8" })).access_token;
    tokenAt = Date.now();
  }
  return token;
}

async function call(path: string, body?: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${auth()}`, "Content-Type": "application/json", "Accept-Encoding": "gzip" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.ok) return r.json();
    if (attempt < 2 && r.status >= 500) { await new Promise((res) => setTimeout(res, 2000)); continue; }
    throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`);
  }
}

// ───────────────────────────── viewports ─────────────────────────────

// Move each edge outward until no premise is within 1 m of it.
function clearEdges(t: Territory, b: Bounds): Bounds {
  const mLat = 1 / M_PER_DEG, mLon = 1 / (M_PER_DEG * Math.cos((b.north * Math.PI) / 180));
  const near = (v: Float64Array, x: number, eps: number) => { for (let i = 0; i < v.length; i++) if (Math.abs(v[i] - x) < eps) return true; return false; };
  const out = { ...b };
  while (near(t.lat, out.south, mLat)) out.south -= mLat;
  while (near(t.lat, out.north, mLat)) out.north += mLat;
  while (near(t.lon, out.west, mLon)) out.west -= mLon;
  while (near(t.lon, out.east, mLon)) out.east += mLon;
  return out;
}

const list = (xs?: string[]) => (xs && xs.length ? xs.join(",") : "");
const filterBody = (f: Filters | undefined) => ({
  customerClasses: list(f?.customerClasses), usageBands: list(f?.usageBands),
  engagementTiers: list(f?.engagementTiers), issueFlags: list(f?.issueFlags),
});

// ───────────────────────────── comparison ────────────────────────────

interface Diff { case: string; h3_index?: string; field: string; local: unknown; warehouse: unknown }
const diffs: Diff[] = [];
const allowed: Record<string, number> = { risk_boundary: 0, theme_tie: 0 };
let compared = 0;

function compareRows(
  name: string, local: Record<string, any>[], wh: Record<string, any>[],
  extra: { themes?: Map<string, Map<string, number>>; riskRaw?: Map<string, number> } = {},
) {
  const L = new Map(local.map((r) => [r.h3_index, r])), W = new Map(wh.map((r) => [r.h3_index, r]));
  for (const k of new Set([...L.keys(), ...W.keys()])) {
    const l = L.get(k), w = W.get(k);
    if (!l || !w) { diffs.push({ case: name, h3_index: k, field: "(cell)", local: Boolean(l), warehouse: Boolean(w) }); continue; }
    compared++;
    for (const f of Object.keys(w)) {
      const a = l[f], b = w[f];
      if (a === b || (a == null && b == null)) continue;
      if (typeof a === "number" && typeof b === "number") {
        if (Math.abs(a - b) < 1e-9) continue;
        if ((f === "centroid_lat" || f === "centroid_lon") && Math.abs(a - b) <= 1e-5) continue;
        if (f === "avg_complaint_risk_pct" && Math.abs(Math.abs(a - b) - 0.1) < 1e-9) {
          const raw = extra.riskRaw?.get(k);
          if (raw !== undefined && Math.abs(raw * 10 - Math.floor(raw * 10) - 0.5) < 1e-6) { allowed.risk_boundary++; continue; }
        }
      }
      if (f === "dominant_theme" && extra.themes) {
        const m = extra.themes.get(k) ?? new Map();
        const max = Math.max(0, ...m.values());
        if (max > 0 && (m.get(b) ?? -1) === max && (m.get(a) ?? -1) === max) { allowed.theme_tie++; continue; }
      }
      diffs.push({ case: name, h3_index: k, field: f, local: a, warehouse: b });
    }
  }
}

// 100 × AVG(p) per cell, unrounded (for the boundary allowance), over the
// rows cells() counts.
function riskRaw(t: Territory, q: MapQuery): Map<string, number> {
  const res = q.resolution;
  const sum = new Map<string, [number, number]>();
  for (const i of matchingRows(t, q, "cells")) {
    const p = t.pComplaint[i];
    if (Number.isNaN(p)) continue;
    const hex = t.cellHex[res][t.h3[res][i] - 1];
    const s = sum.get(hex) ?? [0, 0];
    s[0] += p; s[1]++;
    sum.set(hex, s);
  }
  return new Map([...sum].map(([k, [s, n]]) => [k, (100 * s) / n]));
}

// ─────────────────────────────── main ────────────────────────────────

async function main() {
  const started = Date.now();
  const r = await fetch(`${base}/api/map/territory`, { headers: { Authorization: `Bearer ${auth()}`, "Accept-Encoding": "gzip" } });
  if (!r.ok) throw new Error(`territory: HTTP ${r.status}`);
  const raw = new Uint8Array(await r.arrayBuffer());
  // fetch decodes Content-Encoding itself; the proxy may also have.
  const payload = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  const t = prepareTerritory(payload);
  console.log(`territory ${t.version}: ${t.rows} premises`);
  const { programs } = await call("/api/reference");

  const bb = t.dt.header.bbox;
  const cLat = (bb.south + bb.north) / 2, cLon = (bb.west + bb.east) / 2;
  const centres = quick ? [[cLat, cLon]] : [[cLat, cLon], [cLat + (bb.north - cLat) / 2, cLon - (cLon - bb.west) / 2], [cLat - (cLat - bb.south) / 2, cLon + (bb.east - cLon) / 2]];
  const zooms = quick ? [10] : [8, 10, 12];
  const grains: Grain[] = ["customer", "premise"];
  const centre10 = clearEdges(t, viewport(cLat, cLon, 10));

  type Job = () => Promise<void>;
  const jobs: Job[] = [];
  const cellsCase = (name: string, q: MapQuery, sessionId?: string) => jobs.push(async () => {
    const wh = await call("/api/genie/cells", {
      ...q.bounds, resolution: q.resolution, ...filterBody(q.filters), complaint_theme: q.complaintTheme ?? "",
      grain: q.grain, ...(sessionId ? { sessionId } : {}),
    });
    const lq: MapQuery = seedDifference ? { ...q, grain: q.grain === "premise" ? "customer" : "premise" } : q;
    compareRows(name, cells(t, lq).cells as never, wh.cells, { themes: cellThemeCounts(t, q), riskRaw: riskRaw(t, q) });
  });
  const programCase = (name: string, q: MapQuery, program: { program_id: string; customer_segment: string | null }) => jobs.push(async () => {
    const wh = await call("/api/genie/program-cells", { ...q.bounds, resolution: q.resolution, ...filterBody(q.filters), grain: q.grain, program_id: program.program_id });
    compareRows(name, programCells(t, q, program) as never, wh.cells);
  });
  const outageCase = (name: string, b: Bounds, res: number) => jobs.push(async () => {
    const wh = await call("/api/genie/active-outage-cells", { ...b, resolution: res });
    compareRows(name, activeOutageCells(t, { bounds: b, resolution: res }) as never, wh.cells);
  });
  const dotsCase = (name: string, q: MapQuery) => jobs.push(async () => {
    const wh = await call("/api/genie/points", { ...q.bounds, ...filterBody(q.filters), complaint_theme: q.complaintTheme ?? "", limit: 35000, sample: "attention" });
    if (wh.sampled) { diffs.push({ case: name, field: "(sampled)", local: "all", warehouse: `${wh.count} of ${wh.total}` }); return; }
    const d = territoryDots(t, q);
    const rows = Array.from(d.rows!);
    // Keyed by premise: one dot per occupied premise (an account can hold several).
    const keys: string[] = [];
    for (let i = 0; i < rows.length; i += 100_000) {
      keys.push(...(await call("/api/map/rows", { source_version: t.version, rows: rows.slice(i, i + 100_000) })).premise_number);
    }
    const L = new Map(keys.map((k, j) => [k, rows[j]]));
    const W = new Map((wh.customers as Record<string, any>[]).map((c) => [String(c.premise_number), c]));
    if (L.size !== rows.length || W.size !== wh.customers.length) {
      diffs.push({ case: name, field: "(duplicate premise)", local: rows.length - L.size, warehouse: wh.customers.length - W.size });
    }
    compared += W.size;
    for (const k of W.keys()) if (!L.has(k)) diffs.push({ case: name, field: "(dot)", local: false, warehouse: k });
    for (const k of L.keys()) if (!W.has(k)) diffs.push({ case: name, field: "(dot)", local: k, warehouse: false });
    // Every field the dot draws or shows (map/dots.ts), against /points' row.
    const dotIndex = new Map(rows.map((r, j) => [r, j]));
    const flags: [string, Parameters<typeof dotFlag>[1]][] = [["payment_stressed_flag", "payment_stressed"], ["critical_care_flag", "critical_care"]];
    for (const [k, w] of W) {
      const i = L.get(k);
      if (i === undefined) continue;
      const j = dotIndex.get(i)!;
      for (const f of DOT_NUMS) {
        const a = Number.isNaN(d.nums[f][j]) ? null : d.nums[f][j];
        const b = w[f] == null ? null : Number(w[f]);
        if (a === b || (a !== null && b !== null && Math.abs(a - b) < 1e-4)) continue;
        diffs.push({ case: name, field: f, local: a, warehouse: b, h3_index: k });
      }
      for (const f of DOT_CODES) if (dotCode(d, f, j) !== (w[f] ?? null)) diffs.push({ case: name, field: f, local: dotCode(d, f, j), warehouse: w[f], h3_index: k });
      for (const [f, flag] of flags) {
        const b = w[f] === true || w[f] === "true";
        if (dotFlag(d, flag, j) !== b) diffs.push({ case: name, field: f, local: dotFlag(d, flag, j), warehouse: w[f], h3_index: k });
      }
    }
  });

  for (const [la, lo] of centres) for (const z of zooms) {
    const b = clearEdges(t, viewport(la, lo, z));
    const res = h3ResolutionForZoom(z);
    for (const g of grains) {
      cellsCase(`cells z${z} ${la.toFixed(3)},${lo.toFixed(3)} ${g}`, { bounds: b, resolution: res, grain: g });
      const prog = programs[0];
      if (prog) programCase(`program ${prog.program_id} z${z} ${g}`, { bounds: b, resolution: res, grain: g }, prog);
    }
    outageCase(`active-outage z${z} ${la.toFixed(3)},${lo.toFixed(3)}`, b, res);
    if (z >= 10) dotsCase(`dots z${z} ${la.toFixed(3)},${lo.toFixed(3)}`, { bounds: b, resolution: res });
  }

  const res10 = h3ResolutionForZoom(10);
  const singleFilters: [string, Filters][] = [
    ["class=Residential", { customerClasses: ["Residential"] }], ["usage=high", { usageBands: ["high"] }],
    ["engagement=high", { engagementTiers: ["high"] }],
    ...["payment_stress", "churn_high", "critical_care", "frequent_outages", "high_complaints", "liheap"]
      .map((f) => [`flag=${f}`, { issueFlags: [f] }] as [string, Filters]),
    ["combo", { customerClasses: ["Residential"], engagementTiers: ["medium", "low"], issueFlags: ["payment_stress", "churn_high"] }],
  ];
  if (!quick) {
    for (const g of grains) {
      for (const [n, f] of singleFilters) cellsCase(`cells z10 ${n} ${g}`, { bounds: centre10, resolution: res10, grain: g, filters: f });
      for (const theme of t.theme.names) cellsCase(`cells z10 theme=${theme} ${g}`, { bounds: centre10, resolution: res10, grain: g, complaintTheme: theme });
      cellsCase(`cells z10 theme=+filter ${g}`, { bounds: centre10, resolution: res10, grain: g, complaintTheme: t.theme.names[0], filters: singleFilters[0][1] });
      for (const p of programs) programCase(`program ${p.program_id} z10 ${g}`, { bounds: centre10, resolution: res10, grain: g }, p);
      programCase(`program ${programs[0]?.program_id} z10 combo ${g}`, { bounds: centre10, resolution: res10, grain: g, filters: singleFilters.at(-1)![1] }, programs[0]);
    }
    for (const [n, f] of singleFilters.slice(0, 4)) dotsCase(`dots z10 ${n}`, { bounds: centre10, resolution: res10, filters: f });
    for (const theme of t.theme.names.slice(0, 3)) dotsCase(`dots z10 theme=${theme}`, { bounds: centre10, resolution: res10, complaintTheme: theme });
  }

  // Run the independent requests 4 at a time.
  let next = 0;
  if (!cohortsOnly) await Promise.all(Array.from({ length: 4 }, async () => { while (next < jobs.length) await jobs[next++](); }));

  // Cohorts: one session each, set through /api/focus/set with the
  // definer the map sends, and the mask the map computes from it
  // (client/src/map/cohort.ts). Cohort parity: the rail's counts
  // (/focus/summary, /genie/group) equal the mask's, and the cells match.
  const cohortCases: { name: string; grain: Grain; definer: Record<string, unknown>; spec: CohortSpec | null }[] = [];
  {
    // Box: the central z10 viewport's middle third, drawn over the cells (the
    // res-8 hexes it touches) and over the dots (the premises inside it).
    // At z13 the box cuts cells, so the drawn rows are written as cells plus
    // leftover premises (focusRows.ts), and the spread reaches outside it.
    const hexRes = 8;
    let inBox: number[] = [];
    for (const z of [10, 13]) {
      const v = viewport(cLat, cLon, z);
      const midB = { south: cLat - (v.north - cLat) / 3, north: cLat + (v.north - cLat) / 3, west: cLon - (cLon - v.west) / 3, east: cLon + (cLon - v.west) / 3 };
      const hexes = new Set<number>();
      inBox = [];
      for (let i = 0; i < t.rows; i++) if (t.lat[i] >= midB.south && t.lat[i] <= midB.north && t.lon[i] >= midB.west && t.lon[i] <= midB.east) { hexes.add(t.h3[hexRes][i]); inBox.push(i); }
      const hexList = [...hexes].map((c) => t.cellHex[hexRes][c - 1]);
      // The grains the map sends: hex definers spread only at Customer grain,
      // drawn dots at every grain but Premise.
      for (const g of [...grains, "owner" as Grain]) {
        cohortCases.push({ name: `cohort box z${z} hexes ${g}`, grain: g, definer: { hexes: hexList, hexRes, grain: g }, spec: { kind: "hexes", resolution: hexRes, cells: hexList, spread: cohortSpreads("hexes", g) } });
        const rows = Uint32Array.from(inBox);
        cohortCases.push({ name: `cohort box z${z} rows ${g}`, grain: g, definer: { rows: bitsToBase64(rowsToBits(rows, t.rows)), source_version: t.version, grain: g }, spec: { kind: "rows", rows, spread: cohortSpreads("rows", g) } });
      }
    }
    // A clicked hex: the res-8 cell holding the most premises in the box.
    const per = new Map<number, number>();
    for (const i of inBox) per.set(t.h3[hexRes][i], (per.get(t.h3[hexRes][i]) ?? 0) + 1);
    const busiest = [...per.entries()].sort((a, b) => b[1] - a[1])[0];
    if (!busiest) throw new Error("the z13 box holds no premises: pick another centre");
    const top = t.cellHex[hexRes][busiest[0] - 1];
    for (const g of grains) cohortCases.push({ name: `cohort hex ${g}`, grain: g, definer: { hex: { cellId: top, resolution: hexRes }, grain: g }, spec: { kind: "hexes", resolution: hexRes, cells: [top], spread: cohortSpreads("hexes", g) } });
    // Attributes: customer-level.
    const f: Filters = { customerClasses: ["Commercial"], issueFlags: ["payment_stress", "high_complaints"] };
    for (const g of grains) cohortCases.push({ name: `cohort attributes ${g}`, grain: g, definer: { filters: filterBody(f), grain: g }, spec: { kind: "filters", filters: f } });
    // SQL (a Genie answer): its rows come back with the ack (spec null: the
    // mask is what came back, checked against the attribute mask it equals).
    if (!catalogSchema) console.warn("no --schema: skipping the sql cohort case");
    else cohortCases.push({
      name: "cohort sql", grain: "customer", spec: null,
      definer: { sql: `SELECT customer_id FROM ${catalogSchema}.dim_customer WHERE customer_class = 'Commercial'`, territoryVersion: t.version },
    });
  }
  const cohortDiff = (name: string, field: string, local: unknown, warehouse: unknown) => {
    compared++;
    if (local !== warehouse) diffs.push({ case: name, field, local, warehouse });
  };
  if (!quick) {
    for (const c of cohortCases) {
      const sessionId = `parity-${randomUUID()}`;
      const ack = await call("/api/focus/set", { sessionId, ...c.definer });
      try {
        let mask: Uint8Array;
        if (c.spec) mask = cohortMask(t, c.spec);
        else {
          if (typeof ack.rows !== "string" || ack.source_version !== t.version) {
            diffs.push({ case: c.name, field: "(rows)", local: "rows of this build", warehouse: ack.source_version ?? "none" });
            continue;
          }
          mask = cohortMask(t, { kind: "bits", bits: base64ToBits(ack.rows) });
          const want = cohortMask(t, { kind: "filters", filters: { customerClasses: ["Commercial"] } });
          let off = 0;
          for (let i = 0; i < t.rows; i++) if (mask[i] !== want[i]) off++;
          cohortDiff(c.name, "rows ≠ the same cohort as attributes", 0, off);
        }
        const n = cohortCounts(t, mask);
        const [sum, grp] = await Promise.all([
          call(`/api/focus/summary?sessionId=${encodeURIComponent(sessionId)}`),
          call("/api/genie/group", { sessionId }),
        ]);
        cohortDiff(c.name, "summary.cohortLocations", n.locations, sum.cohortLocations);
        cohortDiff(c.name, "summary.cohortCustomers", n.customers, sum.cohortCustomers);
        cohortDiff(c.name, "group.total", n.locations, grp.total);
        cohortDiff(c.name, "group.distinctCustomers", n.customers, grp.distinctCustomers);
        cohortCounted.push({ case: c.name, ...n });
        for (const z of [8, 10]) {
          const q: MapQuery = { bounds: clearEdges(t, viewport(cLat, cLon, z)), resolution: h3ResolutionForZoom(z), grain: c.grain, cohort: mask };
          const wh = await call("/api/genie/cells", { ...q.bounds, resolution: q.resolution, ...filterBody(undefined), complaint_theme: "", grain: c.grain, sessionId });
          compareRows(`${c.name} z${z}`, cells(t, q).cells as never, wh.cells, { themes: cellThemeCounts(t, q), riskRaw: riskRaw(t, q) });
        }
      } finally {
        await call("/api/focus/clear", { sessionId }).catch(() => {});
      }
    }
  }

  const byCase: Record<string, number> = {};
  for (const d of diffs) byCase[d.case] = (byCase[d.case] ?? 0) + 1;
  const report = {
    url: base, territory_version: t.version, premises: t.rows, cases: (cohortsOnly ? 0 : jobs.length) + (quick ? 0 : cohortCases.length * 2),
    cells_or_dots_compared: compared, differences: diffs.length, allowed, by_case: byCase, cohorts: cohortCounted,
    first_differences: diffs.slice(0, 40), seconds: Math.round((Date.now() - started) / 1000),
  };
  console.log(JSON.stringify(report, null, 2));
  if (outFile) writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
  process.exit(diffs.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
