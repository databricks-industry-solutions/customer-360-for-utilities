// Browser map aggregation (client/src/map/aggregate.ts): every route's
// answer against a naive reference written straight from the SQL's semantics
// over the source rows (exec_map_cells / exec_map_program_cells /
// exec_map_active_outage_cells / fetchMapPoints), across viewports, both
// grains, every filter, themes and cohorts; the unfiltered fast path against
// the full scan; the rounding helpers; and the worker service's latest-wins.
import { latLngToCell } from "h3-js";
import { describe, expect, it } from "vitest";
import {
  type Bounds, type Filters, type Grain, type MapQuery, type Territory,
  activeOutageCells, cells, dotRows, prepareTerritory, programAdoption, programCells, roundDoubleHalfUp, roundRatio,
} from "../../client/src/map/aggregate";
import { TerritoryService, type Reply, type WireQuery } from "../../client/src/map/territoryService";
import { DOT_CODES, dotCode, dotFlag, dotPaint, pointDots, territoryDots, territoryOutagePoints } from "../../client/src/map/dots";
import { TerritoryBuilder } from "../../server/territoryBuild";
import { base64ToBits, bitsToBase64, bitsToRows, cohortCounts, cohortMask, cohortSpreads, rowsToBits } from "../../client/src/map/cohort";
import { coverRows, coverSql, premiseIdsToBits } from "../../server/focusRows";

// ───────────────────────────────── fixture ─────────────────────────────────

type Row = Record<string, any>;
const THEMES = ["billing", "outage", "service", "meter"];

// A seeded PRNG, so failures reproduce.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

interface Fx {
  premise: Row[]; theme: Row[]; program: Row[]; outage: Row[];
  // customer → theme → [filed, unmapped]; premise → theme → pinned
  cust: Map<string, Map<string, [number, number]>>; pinned: Map<string, Map<string, number>>;
}

function fixture(n: number, seed = 1): Fx {
  const r = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  // Positions on a grid (spacing 0.002°), so a viewport edge between grid
  // lines never sits within quantization error of a premise.
  const premise: Row[] = [];
  const customerOf: string[] = [];
  for (let i = 0; i < n; i++) {
    // ~20% of premises belong to a multi-premise customer, often in the same cell.
    const cid = i > 0 && r() < 0.2 ? customerOf[Math.floor(r() * i)] : `C${i}`;
    customerOf.push(cid);
  }
  const custAttrs = new Map<string, Row>();
  for (const cid of new Set(customerOf)) {
    custAttrs.set(cid, {
      customer_class: pick(["Residential", "Residential", "Commercial", null]),
      usage_band: pick(["low", "medium", "high"]), engagement_tier: pick(["low", "medium", "high", null]),
      churn_risk_band: pick(["low", "medium", "high"]), risk_tier: pick(["low", "elevated", "high", null]),
      top_category: pick(["billing", "outage"]),
      payment_stressed_flag: r() < 0.3, high_user_flag: r() < 0.2, critical_care_flag: r() < 0.1,
      liheap_eligible: pick([true, false, null]), enrolled_any: r() < 0.3,
      recent_complaint_count_90d: Math.floor(r() * 4), recent_outage_minutes_90d: Math.floor(r() * 400),
      digital_adoption_score: r() < 0.1 ? null : Math.floor(r() * 101),
      p_complaint_30d: r() < 0.15 ? null : Math.fround(r()),
    });
  }
  const cust = new Map<string, Map<string, [number, number]>>();
  for (const cid of custAttrs.keys()) {
    const m = new Map<string, [number, number]>();
    for (const th of THEMES) if (r() < 0.25) { const c = 1 + Math.floor(r() * 3); m.set(th, [c, Math.floor(r() * (c + 1))]); }
    cust.set(cid, m);
  }
  const pinned = new Map<string, Map<string, number>>();
  for (let i = 0; i < n; i++) {
    const lat = 41.9 + 0.002 * (Math.floor(r() * 120) + 0.5), lon = -87.9 + 0.002 * (Math.floor(r() * 160) + 0.5);
    const pid = (BigInt(i) * 7919n + 12345n - (i % 2 ? 2n ** 60n : 0n)).toString();
    const cid = customerOf[i];
    const a = custAttrs.get(cid)!;
    const pm = new Map<string, number>();
    for (const th of THEMES) if (r() < 0.1) pm.set(th, 1 + Math.floor(r() * 2));
    pinned.set(pid, pm);
    const cm = cust.get(cid)!;
    const row: Row = {
      premise_id: pid, customer_id: cid, latitude: lat, longitude: lon, ...a,
      complaints_customer_90d: [...cm.values()].reduce((s, v) => s + v[0], 0),
      complaints_unmapped_90d: [...cm.values()].reduce((s, v) => s + v[1], 0),
      complaints_premise_90d: [...pm.values()].reduce((s, v) => s + v, 0),
      outage_minutes_premise_90d: Math.floor(r() * 600), is_currently_out: r() < 0.15,
    };
    row.attention_score = (a.payment_stressed_flag ? 4 : 0) + (a.churn_risk_band === "high" ? 3 : 0)
      + Math.min(a.recent_complaint_count_90d, 5) + (a.recent_outage_minutes_90d >= 180 ? 2 : 0) + (a.critical_care_flag ? 2 : 0);
    for (const res of [5, 6, 7, 8, 9]) row[`h3_res${res}`] = BigInt(`0x${latLngToCell(lat, lon, res)}`).toString();
    premise.push(row);
  }
  const per = new Map<string, number>();
  for (const p of premise) per.set(p.customer_id, (per.get(p.customer_id) ?? 0) + 1);
  for (const p of premise) p.customer_premise_count = per.get(p.customer_id);
  const theme: Row[] = [];
  for (const p of premise) {
    const cm = cust.get(p.customer_id)!, pm = pinned.get(p.premise_id)!;
    for (const th of new Set([...cm.keys(), ...pm.keys()])) {
      theme.push({ premise_id: p.premise_id, sub_category: th, complaints_customer: cm.get(th)?.[0] ?? 0,
        complaints_premise: pm.get(th) ?? 0, complaints_unmapped: cm.get(th)?.[1] ?? 0 });
    }
  }
  const program: Row[] = [];
  for (const p of premise) for (const pid of ["PRG-A", "PRG-B"]) {
    const ce = r() < 0.3, pe = r() < 0.2, der = r() < 0.1;
    if (ce || pe || der) program.push({ premise_id: p.premise_id, program_id: pid, customer_enrolled: ce, premise_enrolled: pe, has_der: der });
  }
  const outage: Row[] = premise.filter((p) => p.is_currently_out).map((p, k) => ({
    premise_id: p.premise_id, customer_class: p.customer_class, critical_care_flag: p.critical_care_flag,
    priority_restoration_flag: k % 2 === 0, out_since: new Date(Date.UTC(2026, 10, 7)), estimated_restoration_at: null,
    minutes_out_so_far: 30 + k, active_outage_id: `AO-${k % 3}`, cause_code: "storm", weather_category: "wind", crew_status: "dispatched",
  }));
  return { premise, theme, program, outage, cust, pinned };
}

function territoryOf(fx: Fx): Territory {
  const b = new TerritoryBuilder(fx.premise.length);
  for (const r of fx.premise) b.addPremise(r);
  for (const r of fx.theme) b.addTheme(r);
  for (const r of fx.program) b.addProgram(r);
  for (const r of fx.outage) b.addOutage(r);
  return prepareTerritory(b.finish({ source_version: "v1", built_at: null }).payload);
}

// ─────────────────────────── naive reference (SQL) ──────────────────────────

const hexAt = (p: Row, res: number) => BigInt(p[`h3_res${res}`]).toString(16);
const inB = (p: Row, b: Bounds) => p.latitude >= b.south && p.latitude <= b.north && p.longitude >= b.west && p.longitude <= b.east;

function passesFilter(p: Row, f?: Filters): boolean {
  if (f?.customerClasses?.length && !f.customerClasses.includes(p.customer_class)) return false;
  if (f?.usageBands?.length && !f.usageBands.includes(p.usage_band)) return false;
  if (f?.engagementTiers?.length && !f.engagementTiers.includes(p.engagement_tier)) return false;
  if (f?.issueFlags?.length) {
    const fl = f.issueFlags;
    if (!((fl.includes("payment_stress") && p.payment_stressed_flag) || (fl.includes("critical_care") && p.critical_care_flag)
      || (fl.includes("churn_high") && p.churn_risk_band === "high") || (fl.includes("frequent_outages") && p.recent_outage_minutes_90d >= 180)
      || (fl.includes("liheap") && p.liheap_eligible === true) || (fl.includes("high_complaints") && p.recent_complaint_count_90d >= 2))) return false;
  }
  return true;
}

// Exact half-up rounding of scale * num / den to `d` places (BigInt).
function half(num: number, den: number, scale: number, d: number): number {
  const m = 10n ** BigInt(d);
  return Number((2n * BigInt(scale) * m * BigInt(num) + BigInt(den)) / (2n * BigInt(den))) / Number(m);
}

interface NaiveQ { bounds: Bounds; resolution: number; grain: Grain; filters?: Filters; theme?: string; cohort?: Set<string> }

function naiveCells(fx: Fx, q: NaiveQ) {
  const premiseGrain = q.grain === "premise";
  const civ = fx.premise.filter((p) => inB(p, q.bounds) && passesFilter(p, q.filters)
    && (!q.theme || (fx.cust.get(p.customer_id)!.get(q.theme)?.[0] ?? 0) > 0 || (premiseGrain && (fx.pinned.get(p.premise_id)!.get(q.theme) ?? 0) > 0))
    && (!q.cohort || q.cohort.has(p.premise_id)));
  const by = new Map<string, Row[]>();
  for (const p of civ) { const k = hexAt(p, q.resolution); by.set(k, [...(by.get(k) ?? []), p]); }
  return [...by].map(([h3, rows]) => {
    const n = rows.length;
    const cnt = (f: (p: Row) => boolean) => rows.filter(f).length;
    const sum = (f: (p: Row) => number) => rows.reduce((s, p) => s + f(p), 0);
    const custs = [...new Map(rows.map((p) => [p.customer_id, p])).values()];
    const filed = (p: Row) => (q.theme ? fx.cust.get(p.customer_id)!.get(q.theme)?.[0] ?? 0 : p.complaints_customer_90d);
    const unm = (p: Row) => (q.theme ? fx.cust.get(p.customer_id)!.get(q.theme)?.[1] ?? 0 : p.complaints_unmapped_90d);
    const pin = (p: Row) => (q.theme ? fx.pinned.get(p.premise_id)!.get(q.theme) ?? 0 : p.complaints_premise_90d);
    const complC = custs.reduce((s, p) => s + filed(p), 0), complP = sum(pin);
    const outC = sum((p) => p.recent_outage_minutes_90d), outP = sum((p) => p.outage_minutes_premise_90d);
    const ps = rows.filter((p) => p.p_complaint_30d != null);
    const themes = new Map<string, number>();
    for (const p of rows) for (const [th, [c]] of fx.cust.get(p.customer_id)!) themes.set(th, (themes.get(th) ?? 0) + c);
    const best = [...themes].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    const pct = (k: number) => half(k, n, 100, 1);
    const nPs = cnt((p) => p.payment_stressed_flag), nCh = cnt((p) => p.churn_risk_band === "high");
    const nCc = cnt((p) => p.critical_care_flag), nLh = cnt((p) => p.liheap_eligible === true);
    const nEn = cnt((p) => p.engagement_tier === "high"), nHu = cnt((p) => p.high_user_flag);
    const nRh = cnt((p) => p.risk_tier === "high"), nRe = cnt((p) => p.risk_tier === "high" || p.risk_tier === "elevated");
    const nEnr = custs.filter((p) => p.enrolled_any).length;
    return {
      h3_index: h3, n_customers: n, n_residential: cnt((p) => p.customer_class === "Residential"), n_commercial: cnt((p) => p.customer_class === "Commercial"),
      n_payment_stressed: nPs, pct_payment_stressed: pct(nPs), n_churn_high: nCh, pct_churn_high: pct(nCh),
      n_critical_care: nCc, pct_critical_care: pct(nCc), n_liheap: nLh, pct_liheap: pct(nLh),
      n_engagement_high: nEn, pct_engagement_high: pct(nEn), n_high_usage: nHu, pct_high_usage: pct(nHu),
      avg_digital_adoption: half(sum((p) => p.digital_adoption_score ?? 0), n, 1, 0),
      sum_outage_minutes_90d: premiseGrain ? outP : outC,
      avg_outage_min_per_customer_90d: half(premiseGrain ? outP : outC, n, 1, 1),
      sum_complaints_90d: premiseGrain ? complP : complC,
      complaints_per_1k_90d: half(premiseGrain ? complP : complC, premiseGrain ? n : custs.length, 1000, 1),
      n_complaints_unmapped: premiseGrain ? custs.reduce((s, p) => s + unm(p), 0) : 0,
      avg_complaint_risk_pct: ps.length ? roundDoubleHalfUp(100 * (ps.reduce((s, p) => s + p.p_complaint_30d, 0) / ps.length), 1) : null,
      n_risk_high: nRh, pct_risk_high: pct(nRh), n_risk_elevated_plus: nRe, pct_risk_elevated_plus: pct(nRe),
      dominant_theme: best ? best[0] : "none",
      n_enrolled_any_program: nEnr, pct_enrolled_any_program: pct(nEnr),
    };
  });
}

const sortByHex = <T extends { h3_index: string }>(xs: T[]) => [...xs].sort((a, b) => (a.h3_index < b.h3_index ? -1 : 1));

// Viewports with edges between grid lines.
function viewports(r: () => number, k: number): Bounds[] {
  const out: Bounds[] = [{ south: 41.8, north: 42.2, west: -88, east: -87.5 }];
  for (let j = 0; j < k; j++) {
    const s = 41.9 + 0.002 * Math.floor(r() * 100), w = -87.9 + 0.002 * Math.floor(r() * 130);
    out.push({ south: s, north: s + 0.002 * (5 + Math.floor(r() * 40)), west: w, east: w + 0.002 * (5 + Math.floor(r() * 50)) });
  }
  return out;
}

// ────────────────────────────────── tests ──────────────────────────────────

describe("rounding", () => {
  it("roundRatio is half-up on the exact quotient", () => {
    expect(roundRatio(1, 8, 100, 1)).toBe(12.5);        // 12.5 exactly
    expect(roundRatio(1, 16, 100, 1)).toBe(6.3);        // 6.25 → 6.3 (half-up, not banker's)
    expect(roundRatio(1, 3, 100, 1)).toBe(33.3);
    expect(roundRatio(2, 3, 100, 1)).toBe(66.7);
    expect(roundRatio(5, 2, 1, 0)).toBe(3);             // 2.5 → 3
    expect(roundRatio(1, 6, 1000, 1)).toBe(166.7);
    expect(roundRatio(0, 7, 100, 1)).toBe(0);
  });
  it("roundDoubleHalfUp rounds the double's shortest decimal string", () => {
    expect(roundDoubleHalfUp(1.25, 1)).toBe(1.3);
    expect(roundDoubleHalfUp(0.15, 1)).toBe(0.2);       // "0.15" → 0.2 (Math.round(1.5) agrees; toFixed gives 0.1)
    expect(roundDoubleHalfUp(12.34, 1)).toBe(12.3);
    expect(roundDoubleHalfUp(99.95, 1)).toBe(100);
    expect(roundDoubleHalfUp(7, 1)).toBe(7);
    expect(roundDoubleHalfUp(1e-7, 1)).toBe(0);
  });
});

describe("cells() against the SQL's semantics", () => {
  const fx = fixture(1500, 7);
  const t = territoryOf(fx);
  const r = rng(99);
  const vps = viewports(r, 6);
  const grains: Grain[] = ["customer", "premise"];
  const filters: (Filters | undefined)[] = [
    undefined, { customerClasses: ["Residential"] }, { usageBands: ["high", "low"] }, { engagementTiers: ["high"] },
    ...["payment_stress", "churn_high", "critical_care", "frequent_outages", "high_complaints", "liheap"].map((f) => ({ issueFlags: [f] })),
    { customerClasses: ["Commercial"], issueFlags: ["payment_stress", "liheap"] },
    { customerClasses: ["Nonexistent"] },
  ];
  const cmp = (q: MapQuery, nq: NaiveQ) => expect(sortByHex(cells(t, q).cells)).toEqual(sortByHex(naiveCells(fx, nq)));

  it("matches at every resolution, grain and viewport, unfiltered (the fast path)", () => {
    for (const res of [5, 6, 7, 8, 9]) for (const b of vps) for (const g of grains) {
      cmp({ bounds: b, resolution: res, grain: g }, { bounds: b, resolution: res, grain: g });
    }
  });

  it("matches with every filter", () => {
    for (const f of filters) for (const g of grains) for (const b of vps.slice(0, 3)) {
      cmp({ bounds: b, resolution: 8, grain: g, filters: f }, { bounds: b, resolution: 8, grain: g, filters: f });
    }
  });

  it("matches with each complaint theme (premise grain adds premise-pinned)", () => {
    for (const th of [...THEMES, "never_seen"]) for (const g of grains) for (const b of vps.slice(0, 3)) {
      cmp({ bounds: b, resolution: 8, grain: g, complaintTheme: th }, { bounds: b, resolution: 8, grain: g, theme: th });
    }
    cmp({ bounds: vps[0], resolution: 7, grain: "premise", complaintTheme: "billing", filters: filters[1] },
      { bounds: vps[0], resolution: 7, grain: "premise", theme: "billing", filters: filters[1] });
  });

  it("matches with a cohort mask", () => {
    const ids = fx.premise.map((x) => x.premise_id);
    const chosen = new Set(ids.filter((_, k) => k % 3 === 0));
    // Build the mask through the builder's own premise order.
    const b = new TerritoryBuilder(fx.premise.length);
    for (const r0 of fx.premise) b.addPremise(r0);
    for (const r0 of fx.theme) b.addTheme(r0);
    for (const r0 of fx.program) b.addProgram(r0);
    for (const r0 of fx.outage) b.addOutage(r0);
    const built = b.finish({ source_version: "v1", built_at: null });
    const t2 = prepareTerritory(built.payload);
    const mask = Uint8Array.from(built.premiseIds, (id) => (chosen.has(id.toString()) ? 1 : 0));
    for (const g of grains) {
      expect(sortByHex(cells(t2, { bounds: vps[0], resolution: 8, grain: g, cohort: mask }).cells))
        .toEqual(sortByHex(naiveCells(fx, { bounds: vps[0], resolution: 8, grain: g, cohort: chosen })));
    }
    // An all-in cohort takes the scan path and equals the unfiltered fast path.
    const all = new Uint8Array(t2.rows).fill(1);
    for (const bb of vps) {
      expect(sortByHex(cells(t2, { bounds: bb, resolution: 9, grain: "customer", cohort: all }).cells))
        .toEqual(sortByHex(cells(t2, { bounds: bb, resolution: 9, grain: "customer" }).cells));
    }
  });

  it("leaves no dirty scratch after a scan throws", () => {
    const q0: MapQuery = { bounds: vps[0], resolution: 8, grain: "customer", filters: { usageBands: ["high"] } };
    const want = cells(t, q0).cells;
    // A cohort whose 50th row read throws, mid-scan (after cells are touched).
    let reads = 0;
    const throwing = new Proxy(new Uint8Array(t.rows).fill(1), {
      get(target, k) { if (typeof k === "string" && /^\d+$/.test(k) && ++reads === 50) throw new Error("boom"); return Reflect.get(target, k); },
    });
    expect(() => cells(t, { ...q0, cohort: throwing as unknown as Uint8Array })).toThrow(/boom/);
    expect(cells(t, q0).cells).toEqual(want);
  });

  it("counts a multi-premise customer once per cell at customer grain", () => {
    const shared = fx.premise.filter((p) => p.customer_premise_count > 1);
    expect(shared.length).toBeGreaterThan(100);
    const { cells: cs } = cells(t, { bounds: vps[0], resolution: 5, grain: "customer" });
    const total = cs.reduce((s, c) => s + c.n_customers, 0);
    expect(total).toBe(fx.premise.length);
    // Once per (cell, customer): a customer whose premises span two cells counts in each.
    const perCell = new Map<string, Row>();
    for (const p of fx.premise) perCell.set(`${hexAt(p, 5)}|${p.customer_id}`, p);
    expect(cs.reduce((s, c) => s + c.sum_complaints_90d, 0)).toBe([...perCell.values()].reduce((s, p) => s + p.complaints_customer_90d, 0));
    // …and fewer than one per premise, since shared customers repeat within a cell.
    expect(perCell.size).toBeLessThan(fx.premise.length);
  });
});

describe("program cells, live-outage cells, dots", () => {
  const fx = fixture(1200, 3);
  const t = territoryOf(fx);
  const vps = viewports(rng(5), 4);

  it("programCells matches exec_map_program_cells at both grains", () => {
    for (const prog of [{ program_id: "PRG-A", customer_segment: "residential" }, { program_id: "PRG-B", customer_segment: "Commercial" },
      { program_id: "PRG-NONE", customer_segment: "Residential" }, { program_id: "PRG-A", customer_segment: null }]) {
      for (const g of ["customer", "premise"] as Grain[]) for (const b of vps) {
        const f: Filters = { issueFlags: ["payment_stress", "churn_high"] };
        for (const filters of [undefined, f]) {
          const local = programCells(t, { bounds: b, resolution: 8, grain: g, filters }, prog);
          const civ = fx.premise.filter((p) => inB(p, b) && passesFilter(p, filters));
          const enr = (p: Row) => fx.program.some((x) => x.premise_id === p.premise_id && x.program_id === prog.program_id
            && (g === "premise" ? x.premise_enrolled : x.customer_enrolled));
          const elig = (p: Row) => prog.customer_segment != null && p.customer_class?.toLowerCase() === prog.customer_segment.toLowerCase();
          const by = new Map<string, Row[]>();
          for (const p of civ) { const k = hexAt(p, 8); by.set(k, [...(by.get(k) ?? []), p]); }
          const want = [...by].map(([h3, rows]) => {
            const n = rows.length, e = rows.filter(elig).length, en = rows.filter(enr).length, nee = rows.filter((p) => elig(p) && !enr(p)).length;
            return { h3_index: h3, n_customers: n, n_eligible: e, n_enrolled: en, n_not_enrolled_eligible: nee,
              pct_enrolled: half(en, n, 100, 1), pct_gap: e ? half(nee, e, 100, 1) : null,
              centroid_lat: rows.reduce((s, p) => s + p.latitude, 0) / n, centroid_lon: rows.reduce((s, p) => s + p.longitude, 0) / n };
          });
          const strip = (xs: any[]) => sortByHex(xs).map(({ centroid_lat, centroid_lon, ...rest }) => ({ ...rest, c: [Math.round(centroid_lat * 1e4), Math.round(centroid_lon * 1e4)] }));
          expect(strip(local)).toEqual(strip(want));
        }
      }
    }
  });

  it("activeOutageCells counts everyone in view and who is out", () => {
    for (const b of vps) {
      const civ = fx.premise.filter((p) => inB(p, b));
      const by = new Map<string, Row[]>();
      for (const p of civ) { const k = hexAt(p, 7); by.set(k, [...(by.get(k) ?? []), p]); }
      const want = [...by].map(([h3, rows]) => {
        const out = rows.filter((p) => p.is_currently_out).length;
        return { h3_index: h3, n_customers: rows.length, n_currently_out: out, pct_currently_out: half(out, rows.length, 100, 1) };
      });
      expect(sortByHex(activeOutageCells(t, { bounds: b, resolution: 7 }))).toEqual(sortByHex(want));
    }
  });

  it("dotRows is /points' population: filters, customer-filed theme at every grain, cohort ignored", () => {
    const b = new TerritoryBuilder(fx.premise.length);
    for (const r0 of fx.premise) b.addPremise(r0);
    for (const r0 of fx.theme) b.addTheme(r0);
    for (const r0 of fx.program) b.addProgram(r0);
    const built = b.finish({ source_version: "v1", built_at: null });
    const t2 = prepareTerritory(built.payload);
    const idOf = (rows: Int32Array) => new Set(Array.from(rows, (i) => built.premiseIds[i].toString()));
    for (const bb of vps) for (const theme of [undefined, "billing"]) for (const filters of [undefined, { usageBands: ["high"] }]) {
      for (const grain of ["customer", "premise"] as Grain[]) {
        const got = idOf(dotRows(t2, { bounds: bb, resolution: 9, filters, complaintTheme: theme, grain, cohort: new Uint8Array(t2.rows) }));
        const want = new Set(fx.premise.filter((p) => inB(p, bb) && passesFilter(p, filters)
          && (!theme || (fx.cust.get(p.customer_id)!.get(theme)?.[0] ?? 0) > 0)).map((p) => p.premise_id));
        expect(got).toEqual(want);
      }
    }
    // Program adoption: is_enrolled is the customer's, has_der the premise's.
    for (let i = 0; i < t2.rows; i++) {
      const src = fx.program.find((x) => x.premise_id === built.premiseIds[i].toString() && x.program_id === "PRG-A");
      expect(programAdoption(t2, i, "PRG-A")).toEqual({ is_enrolled: Boolean(src?.customer_enrolled), has_der: Boolean(src?.has_der) });
    }
  });
});

describe("dots bundle (dots.ts)", () => {
  const fx = fixture(900, 7);
  const b = new TerritoryBuilder(fx.premise.length);
  for (const r0 of fx.premise) b.addPremise(r0);
  for (const r0 of fx.theme) b.addTheme(r0);
  for (const r0 of fx.program) b.addProgram(r0);
  for (const r0 of fx.outage) b.addOutage(r0);
  const built = b.finish({ source_version: "v1", built_at: null });
  const t = prepareTerritory(built.payload);
  const src = (row: number) => fx.premise.find((p) => p.premise_id === built.premiseIds[row].toString())!;
  const bounds: Bounds = { south: 41.95, north: 42.1, west: -87.85, east: -87.7 };
  const SOURCE: Record<string, string> = { complaint_risk_tier: "risk_tier", complaint_risk_category: "top_category" };

  it("carries every in-view dot with /points' fields, the theme-narrowed premise count, adoption and in_focus", () => {
    const cohort = new Uint8Array(t.rows);
    for (let i = 0; i < t.rows; i += 3) cohort[i] = 1;
    for (const theme of [undefined, "billing"]) {
      const d = territoryDots(t, { bounds, resolution: 9, complaintTheme: theme, cohort }, { program_id: "PRG-A", customer_segment: null });
      // /points' population, in its draw order (attention DESC, then row).
      expect([...d.rows!].sort((a, b) => a - b)).toEqual(Array.from(dotRows(t, { bounds, resolution: 9, complaintTheme: theme })));
      for (let k = 1; k < d.n; k++) {
        const a = src(d.rows![k - 1]).attention_score, b = src(d.rows![k]).attention_score;
        expect(a > b || (a === b && d.rows![k - 1] < d.rows![k])).toBe(true);
      }
      expect(d.n).toBeGreaterThan(20);
      for (let k = 0; k < d.n; k++) {
        const row = d.rows![k], p = src(row);
        expect(d.positions[2 * k]).toBeCloseTo(p.longitude, 5);
        expect(d.positions[2 * k + 1]).toBeCloseTo(p.latitude, 5);
        expect(d.nums.recent_complaint_count_90d[k]).toBe(p.recent_complaint_count_90d);
        const pinned = theme ? (fx.pinned.get(p.premise_id)!.get(theme) ?? 0) : p.complaints_premise_90d;
        expect(d.nums.premise_complaint_count_90d[k]).toBe(pinned);
        expect(d.nums.recent_outage_minutes_90d[k]).toBe(p.recent_outage_minutes_90d);
        expect(Number.isNaN(d.nums.digital_adoption_score[k]) ? null : d.nums.digital_adoption_score[k]).toBe(p.digital_adoption_score);
        if (p.p_complaint_30d == null) expect(Number.isNaN(d.nums.complaint_risk_pct[k])).toBe(true);
        else expect(d.nums.complaint_risk_pct[k]).toBeCloseTo(roundDoubleHalfUp(100 * p.p_complaint_30d, 1), 4);
        expect(d.nums.attention_score[k]).toBe(p.attention_score);
        for (const f of DOT_CODES) expect(dotCode(d, f, k)).toBe(p[SOURCE[f] ?? f] ?? null);
        expect(dotFlag(d, "payment_stressed", k)).toBe(p.payment_stressed_flag);
        expect(dotFlag(d, "critical_care", k)).toBe(p.critical_care_flag);
        const prog = fx.program.find((x) => x.premise_id === p.premise_id && x.program_id === "PRG-A");
        expect(dotFlag(d, "is_enrolled", k)).toBe(Boolean(prog?.customer_enrolled));
        expect(dotFlag(d, "has_der", k)).toBe(Boolean(prog?.has_der));
        expect(dotFlag(d, "in_focus", k)).toBe(cohort[row] === 1);
      }
    }
  });

  it("builds the same bundle from /points rows (the server path)", () => {
    const pts = [
      { account_number: "A1", premise_number: "P1", latitude: 41.9, longitude: -87.8, customer_class: "Residential", engagement_tier: null,
        churn_risk_band: "high", complaint_risk_tier: "high", complaint_risk_category: "billing", payment_stressed_flag: "true",
        critical_care_flag: false, recent_complaint_count_90d: 2, premise_complaint_count_90d: 1, recent_outage_minutes_90d: 30,
        digital_adoption_score: null, complaint_risk_pct: 12.5, attention_score: 9, in_focus: true },
      { account_number: "A2", premise_number: "P2", latitude: 41.95, longitude: -87.7, customer_class: "Commercial", engagement_tier: "low",
        churn_risk_band: "low", complaint_risk_tier: null, complaint_risk_category: null, payment_stressed_flag: false,
        critical_care_flag: "true", recent_complaint_count_90d: 0, premise_complaint_count_90d: 0, recent_outage_minutes_90d: 0,
        digital_adoption_score: 40, complaint_risk_pct: null, attention_score: 2, is_enrolled: true, has_der: "false" },
    ] as any[];
    const d = pointDots(pts, { program: "PRG-A", cohort: true });
    expect(d.n).toBe(2);
    expect(Array.from(d.positions)).toEqual([-87.8, 41.9, -87.7, 41.95]);
    expect([dotCode(d, "customer_class", 0), dotCode(d, "customer_class", 1), dotCode(d, "engagement_tier", 0)]).toEqual(["Residential", "Commercial", null]);
    expect([dotFlag(d, "payment_stressed", 0), dotFlag(d, "critical_care", 1), dotFlag(d, "in_focus", 0), dotFlag(d, "is_enrolled", 1), dotFlag(d, "has_der", 1)])
      .toEqual([true, true, true, true, false]);
    expect(Number.isNaN(d.nums.digital_adoption_score[0])).toBe(true);
    expect(d.nums.complaint_risk_pct[0]).toBe(12.5);
    expect(d.points).toBe(pts);
  });

  it("paints as the layer's per-row accessors did: ramp, null as 0, dimming, program lens", () => {
    const pts = [
      { recent_complaint_count_90d: 0, is_enrolled: true, has_der: true, in_focus: true },
      { recent_complaint_count_90d: 4, is_enrolled: false, has_der: true, in_focus: false },
      { recent_complaint_count_90d: null, is_enrolled: true, has_der: false, in_focus: true },
      { recent_complaint_count_90d: 2 },
    ].map((p, i) => ({ latitude: 41.9, longitude: -87.8 + i / 100, ...p })) as any[];
    const d = pointDots(pts, { program: "PRG-A", cohort: true });
    let calls = 0;
    const ramp = (v: number): [number, number, number] => { calls++; return [v * 10, 100, 200]; };
    const base = { field: "recent_complaint_count_90d" as const, min: 0, max: 4, color: ramp, program: null, drill: null, selection: null, cohortReady: false, radius: 10 };
    const p1 = dotPaint(d, base);
    expect(Array.from(p1.colors.slice(0, 8))).toEqual([0, 100, 200, 235, 40, 100, 200, 235]);
    expect(Array.from(p1.colors.slice(8, 12))).toEqual([0, 100, 200, 235]); // null → 0
    expect(Array.from(p1.radii)).toEqual([10, 20, 10, 15]);
    expect(calls).toBe(3); // once per distinct value
    // A selection dims the rest (alpha 30); a ready cohort dims dots outside it.
    expect(Array.from(dotPaint(d, { ...base, selection: Uint8Array.from([1, 0, 0, 1]) }).colors.filter((_, i) => i % 4 === 3))).toEqual([235, 30, 30, 235]);
    expect(Array.from(dotPaint(d, { ...base, cohortReady: true }).colors.filter((_, i) => i % 4 === 3))).toEqual([235, 30, 235, 30]);
    // A drill lights only its dots, overriding the selection.
    expect(Array.from(dotPaint(d, { ...base, selection: Uint8Array.from([1, 1, 1, 1]), drill: (k) => k === 3 }).colors.filter((_, i) => i % 4 === 3))).toEqual([30, 30, 30, 235]);
    // Program lens: adoption colours; relevant dots pop (235, ×1.5), the rest fade (26, ×0.8).
    const prog = { derComparison: true, enrolledDetected: [1, 1, 1] as [number, number, number], detectedOnly: [2, 2, 2] as [number, number, number], enrolledOnly: [3, 3, 3] as [number, number, number], neither: [4, 4, 4] as [number, number, number] };
    const p2 = dotPaint(d, { ...base, program: prog });
    expect(Array.from(p2.colors)).toEqual([1, 1, 1, 235, 2, 2, 2, 235, 3, 3, 3, 235, 4, 4, 4, 26]);
    expect(Array.from(p2.radii)).toEqual([15, 15, 15, 8]);
    expect(Array.from(dotPaint(d, { ...base, program: { ...prog, derComparison: false } }).colors.filter((_, i) => i % 4 === 0))).toEqual([1, 4, 1, 4]);
  });

  it("lists the live layer's still-out dots", () => {
    const out = territoryOutagePoints(t, { bounds });
    const want = fx.premise.filter((p) => p.is_currently_out && inB(p, bounds));
    expect(out.length).toBe(want.length);
    expect(out.length).toBeGreaterThan(0);
    for (const o of out) {
      const p = src(o.row);
      expect(p.is_currently_out).toBe(true);
      expect(o.critical_care_flag).toBe(Boolean(p.critical_care_flag));
      expect(o.cause_code).toBe("storm");
      expect(o.latitude).toBeCloseTo(p.latitude, 5);
    }
  });
});

describe("TerritoryService (the worker)", () => {
  const fx = fixture(300, 11);
  const b = new TerritoryBuilder(fx.premise.length);
  for (const r0 of fx.premise) b.addPremise(r0);
  const payload = b.finish({ source_version: "v9", built_at: null }).payload;
  const buf = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer;
  const q = (s: number): WireQuery => ({ bounds: { south: 41.9 + s * 0.01, north: 42.2, west: -88, east: -87.5 }, resolution: 8 });

  function setup() {
    const replies: Reply[] = [];
    const queue: (() => void)[] = [];
    const svc = new TerritoryService((r) => replies.push(r), (fn) => queue.push(fn), () => 0);
    return { replies, svc, run: () => { while (queue.length) queue.shift()!(); } };
  }

  it("loads, then answers only the latest query per channel", () => {
    const { replies, svc, run } = setup();
    svc.handle({ type: "load", buffer: buf });
    expect(replies[0]).toMatchObject({ type: "loaded", version: "v9", rows: 300 });
    svc.handle({ type: "query", channel: "cells", id: 1, kind: "cells", query: q(0) });
    svc.handle({ type: "query", channel: "cells", id: 2, kind: "cells", query: q(1) });
    svc.handle({ type: "query", channel: "dots", id: 3, kind: "dots", query: q(0) });
    svc.handle({ type: "query", channel: "cells", id: 4, kind: "cells", query: q(2) });
    run();
    const byId = (id: number) => replies.filter((r) => "id" in r && r.id === id).map((r) => r.type);
    expect(byId(1)).toEqual(["superseded"]);
    expect(byId(2)).toEqual(["superseded"]);
    expect(byId(3)).toEqual(["result"]);
    expect(byId(4)).toEqual(["result"]);
    const t = prepareTerritory(buf);
    const r4 = replies.find((r) => r.type === "result" && r.id === 4) as Extract<Reply, { type: "result" }>;
    expect(r4.result).toEqual(cells(t, q(2) as MapQuery));
  });

  it("names the version, supersedes pending work on a reload, and refuses a stale cohort", () => {
    const { replies, svc, run } = setup();
    svc.handle({ type: "load", buffer: buf });
    svc.handle({ type: "query", channel: "c", id: 1, kind: "cells", query: q(0) });
    svc.handle({ type: "load", buffer: buf });
    run();
    expect(replies.filter((r) => "id" in r && r.id === 1).map((r) => r.type)).toEqual(["superseded"]);
    svc.handle({ type: "query", channel: "c", id: 2, kind: "dots", query: q(0) });
    run();
    expect(replies.at(-1)).toMatchObject({ type: "result", id: 2, version: "v9" });
    // A cohort of rows outside the territory is refused; a query naming it
    // is then superseded, never answered unfiltered.
    svc.handle({ type: "cohort", id: 10, spec: { kind: "rows", rows: Uint32Array.of(300), spread: false } });
    expect(replies.at(-1)).toMatchObject({ type: "error", id: 10 });
    svc.handle({ type: "query", channel: "c", id: 3, kind: "cells", query: { ...q(0), cohort: 10 } });
    run();
    expect(replies.at(-1)).toMatchObject({ type: "superseded", id: 3 });
    // A reload clears a valid cohort too.
    svc.handle({ type: "cohort", id: 11, spec: { kind: "rows", rows: Uint32Array.of(0, 1, 2), spread: false } });
    expect(replies.at(-1)).toMatchObject({ type: "cohort", id: 11, version: "v9", locations: 3 });
    svc.handle({ type: "load", buffer: buf });
    svc.handle({ type: "query", channel: "c", id: 4, kind: "cells", query: { ...q(0), cohort: 11 } });
    run();
    expect(replies.at(-1)).toMatchObject({ type: "superseded", id: 4 });
  });

  it("applies the cohort a query asks for, and errors before a load", () => {
    const { replies, svc, run } = setup();
    svc.handle({ type: "query", channel: "c", id: 1, kind: "cells", query: q(0) });
    run();
    expect(replies[0]).toMatchObject({ type: "error", id: 1 });
    svc.handle({ type: "load", buffer: buf });
    svc.handle({ type: "cohort", id: 5, spec: { kind: "bits", bits: new Uint8Array(38) } }); // nobody
    svc.handle({ type: "query", channel: "c", id: 2, kind: "cells", query: { ...q(0), cohort: 5 } });
    svc.handle({ type: "query", channel: "d", id: 3, kind: "cells", query: q(0) });
    run();
    const res = (id: number) => (replies.find((r) => r.type === "result" && r.id === id) as Extract<Reply, { type: "result" }>).result as { cells: unknown[] };
    expect(res(2).cells).toEqual([]);
    expect(res(3).cells.length).toBeGreaterThan(0);
    // A newer cohort supersedes queries naming the older one; null clears.
    svc.handle({ type: "cohort", id: 6, spec: null });
    svc.handle({ type: "query", channel: "c", id: 7, kind: "cells", query: { ...q(0), cohort: 5 } });
    run();
    expect(replies.at(-1)).toMatchObject({ type: "superseded", id: 7 });
  });
});

// ───────────────────────────── cohorts ─────────────────────────────

describe("cohort masks", () => {
  const fx = fixture(600, 23);
  const b = new TerritoryBuilder(fx.premise.length);
  for (const r of fx.premise) b.addPremise(r);
  const built = b.finish({ source_version: "v4", built_at: null });
  const t = prepareTerritory(built.payload);
  const prem = (k: number) => fx.premise.find((p) => p.premise_id === built.premiseIds[k].toString())!;
  const rowsOf = (m: Uint8Array) => [...m.keys()].filter((k) => m[k] === 1);
  const spreadNaive = (picked: number[]) => {
    const cust = new Set(picked.map((k) => prem(k).customer_id));
    return [...Array(t.rows).keys()].filter((k) => cust.has(prem(k).customer_id));
  };
  const drawn = [...Array(t.rows).keys()].filter((k) => t.lat[k] < 42.0 && t.lon[k] < -87.8);

  it("rows: the drawn premises, or every premise of their customers", () => {
    expect(drawn.length).toBeGreaterThan(20);
    expect(rowsOf(cohortMask(t, { kind: "rows", rows: Uint32Array.from(drawn), spread: false }))).toEqual(drawn);
    const spread = rowsOf(cohortMask(t, { kind: "rows", rows: Uint32Array.from(drawn), spread: true }));
    expect(spread).toEqual(spreadNaive(drawn));
    expect(spread.length).toBeGreaterThan(drawn.length);
    expect(() => cohortMask(t, { kind: "rows", rows: Uint32Array.of(t.rows), spread: false })).toThrow(/outside/);
  });

  it("hexes: the premises in the cells (spread at customer grain)", () => {
    const cellsHex = [...new Set(drawn.slice(0, 5).map((k) => hexAt(prem(k), 8)))];
    const inCells = [...Array(t.rows).keys()].filter((k) => cellsHex.includes(hexAt(prem(k), 8)));
    expect(rowsOf(cohortMask(t, { kind: "hexes", resolution: 8, cells: cellsHex, spread: false }))).toEqual(inCells);
    expect(rowsOf(cohortMask(t, { kind: "hexes", resolution: 8, cells: cellsHex, spread: true }))).toEqual(spreadNaive(inCells));
    // A cell the territory doesn't hold selects nothing.
    expect(rowsOf(cohortMask(t, { kind: "hexes", resolution: 8, cells: ["8826641b2bfffff"], spread: false }))).toEqual([]);
  });

  it("filters: the rows passing them; counts are distinct premises and customers", () => {
    const f: Filters = { customerClasses: ["Commercial"], issueFlags: ["payment_stress"] };
    const m = cohortMask(t, { kind: "filters", filters: f });
    const want = [...Array(t.rows).keys()].filter((k) => passesFilter(prem(k), f));
    expect(rowsOf(m)).toEqual(want);
    expect(cohortCounts(t, m)).toEqual({ locations: want.length, customers: new Set(want.map((k) => prem(k).customer_id)).size });
    expect(() => cohortMask(t, { kind: "filters", filters: {} })).toThrow();
  });

  it("bits: round trip through base64; wrong sizes are refused", () => {
    const bits = rowsToBits(drawn, t.rows);
    const back = base64ToBits(bitsToBase64(bits));
    expect(bitsToRows(back, t.rows)).toEqual(drawn);
    expect(rowsOf(cohortMask(t, { kind: "bits", bits: back }))).toEqual(drawn);
    expect(bitsToRows(back, t.rows + 8)).toBeNull();
    // A bit past the last row.
    const over = rowsToBits([], 13); over[1] |= 0x80;
    expect(bitsToRows(over, 13)).toBeNull();
    expect(() => cohortMask(t, { kind: "bits", bits: new Uint8Array(3) })).toThrow(/bitset/);
  });

  it("cover: full cells plus leftover premises select exactly the drawn rows", () => {
    for (const sel of [drawn, [...Array(t.rows).keys()], [0, 5, 9], [...Array(t.rows).keys()].filter((k) => k % 3 !== 0)]) {
      const cover = coverRows(built, sel);
      // Evaluate the predicate as the warehouse would, over the same premises.
      const cellSets = cover.cells.map((c) => ({ res: c.res, set: new Set(c.cells.map(String)) }));
      const ids = new Set(cover.premiseIds.map(String));
      const got = [...Array(t.rows).keys()].filter((k) => {
        const p = prem(k);
        return ids.has(p.premise_id) || cellSets.some((c) => c.set.has(p[`h3_res${c.res}`]));
      });
      expect(got).toEqual([...sel].sort((a, c) => a - c));
      expect(cover.terms).toBeLessThanOrEqual(sel.length);
      const sql = coverSql(cover);
      expect(sql).not.toMatch(/[^\w\s.,()=\n-]/);
    }
    // The whole territory is a handful of res-5 cells.
    const all = coverRows(built, [...Array(t.rows).keys()]);
    expect(all.premiseIds).toEqual([]);
    expect(all.cells.every((c) => c.res === 5)).toBe(true);
    expect(coverSql(coverRows(built, []))).toBe("FALSE");
  });

  it("the grain rule: hexes spread only at Customer grain, drawn premises at all but Premise", () => {
    expect(["customer", "premise", "owner", null].map((g) => cohortSpreads("hexes", g))).toEqual([true, false, false, false]);
    expect(["customer", "premise", "owner", null].map((g) => cohortSpreads("rows", g))).toEqual([true, false, true, true]);
  });

  it("premise ids back to rows: duplicates once, unknown ids counted", () => {
    const ids = [built.premiseIds[3], built.premiseIds[3], built.premiseIds[7], "999", null].map((v) => (v === null ? null : String(v)));
    const r = premiseIdsToBits({ rows: t.rows, rowOf: built.rowOf }, ids);
    expect(bitsToRows(r.bits, t.rows)).toEqual([3, 7]);
    expect(r).toMatchObject({ missing: 1, rows: 2 });
  });
});
