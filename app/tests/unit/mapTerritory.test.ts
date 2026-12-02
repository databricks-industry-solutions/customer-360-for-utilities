// Map territory: the binary format's
// round trip and transforms, lat/lon quantization error, the builder's row
// order and child tables, and the endpoint's cache — ETag/304, a version swap
// served from the previous build, sync skew, mode "server", one shared build —
// plus /api/map/rows. Lakebase is a fake over fixture rows.
import type { Request, Response } from "express";
import { latLngToCell } from "h3-js";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  type ColumnInput, codeValue, decodeTerritory, dequantize, encodeTerritory, intColumn, isNull, M_PER_DEG, quantize,
} from "../../client/src/map/territoryFormat";
import { PREMISE_FLAGS, T_OUTAGE, T_PREMISE, T_PROGRAM, T_SHARED, T_THEME, h3Table } from "../../client/src/map/territorySchema";
import { TerritoryBuilder } from "../../server/territoryBuild";
import {
  etagFor, findHandler, rowsHandler, territoryCache, territoryHandler, type TerritoryDeps,
} from "../../server/mapTerritory";
import type { LakebaseQueryable, ServingStatus } from "../../server/entityPlugin";

// ───────────────────────────────── fixtures ─────────────────────────────────

const h3Dec = (lat: number, lon: number, res: number) => BigInt(`0x${latLngToCell(lat, lon, res)}`).toString();

function premiseRow(i: number, version = "v1"): Record<string, unknown> {
  // Spread over ~0.3° around Chicago; ids signed 64-bit, some negative.
  const lat = 41.8 + ((i * 7919) % 1000) / 3333;
  const lon = -87.9 + ((i * 104729) % 1000) / 3333;
  const r: Record<string, unknown> = {
    premise_id: (BigInt(i) * 2654435761n - 2n ** 62n).toString(),
    premise_number: `P-${i}`, account_number: `A-${i}`, customer_id: String(1000 + (i % 7 === 0 ? 1 : i)),
    latitude: lat, longitude: lon,
    customer_class: i % 3 ? "Residential" : "Commercial", usage_band: ["low", "medium", "high"][i % 3],
    engagement_tier: i % 5 ? "medium" : null, churn_risk_band: ["low", "high"][i % 2],
    risk_tier: i % 4 ? "low" : "high", top_category: "billing",
    payment_stressed_flag: i % 2 === 0, high_user_flag: i % 3 === 0, critical_care_flag: i % 11 === 0,
    liheap_eligible: null, enrolled_any: i % 4 === 0, is_currently_out: i % 9 === 0,
    recent_complaint_count_90d: String(i % 4), recent_outage_minutes_90d: String((i * 37) % 900),
    digital_adoption_score: i % 13 ? (i * 3) % 101 : null, complaints_customer_90d: String(i % 4),
    complaints_premise_90d: String(i % 2), complaints_unmapped_90d: "0",
    outage_minutes_premise_90d: String((i * 41) % 2000), attention_score: String(i % 17),
    p_complaint_30d: i % 6 ? Math.fround(((i * 13) % 97) / 97) : null,
    source_version: version, built_at: "2026-11-07 10:00:00+00",
  };
  for (const res of [5, 6, 7, 8, 9]) r[`h3_res${res}`] = h3Dec(lat, lon, res);
  return r;
}

interface Fixture { premise: Record<string, unknown>[]; theme: Record<string, unknown>[]; program: Record<string, unknown>[]; outage: Record<string, unknown>[] }

function fixture(n: number, version = "v1"): Fixture {
  const premise = Array.from({ length: n }, (_, i) => premiseRow(i, version));
  const per = new Map<string, number>();
  for (const r of premise) per.set(String(r.customer_id), (per.get(String(r.customer_id)) ?? 0) + 1);
  for (const r of premise) r.customer_premise_count = String(per.get(String(r.customer_id)));
  const theme = premise.filter((_, i) => i % 4 === 1).flatMap((p, k) => ["billing", "outage"].slice(0, 1 + (k % 2)).map((sub) => ({
    premise_theme_key: `${p.premise_id}|${sub}`, premise_id: p.premise_id, sub_category: sub,
    complaints_customer: "2", complaints_premise: "1", complaints_unmapped: "0", source_version: version,
  })));
  const program = premise.filter((_, i) => i % 3 === 0).map((p, k) => ({
    premise_program_key: `${p.premise_id}|PRG-${k % 2}`, premise_id: p.premise_id, program_id: `PRG-${k % 2}`,
    customer_enrolled: true, premise_enrolled: k % 2 === 0, has_der: false, source_version: version,
  }));
  const outage = premise.filter((p) => p.is_currently_out).map((p, k) => ({
    impact_id: `I-${k}`, premise_id: p.premise_id, customer_class: p.customer_class,
    critical_care_flag: p.critical_care_flag, priority_restoration_flag: k % 2 === 0,
    out_since: new Date(Date.UTC(2026, 10, 7, 8, k)), estimated_restoration_at: k % 3 ? new Date(Date.UTC(2026, 10, 7, 14)) : null,
    minutes_out_so_far: String(30 + k), active_outage_id: `AO-${k % 2}`, cause_code: "storm", weather_category: "wind",
    crew_status: "en_route", source_version: version,
  }));
  return { premise, theme, program, outage };
}

const TABLE: Record<string, keyof Fixture> = {
  serving_map_premise_v1: "premise", serving_map_premise_theme_v1: "theme",
  serving_map_premise_program_v1: "program", serving_map_active_outage_v1: "outage",
};

// A fake Lakebase answering exactly the statements mapTerritory issues.
function fakeDb(state: { fx: Fixture }, log: string[] = []): LakebaseQueryable {
  const cmp = (key: string) => (a: unknown, b: unknown) => {
    if (key === "premise_id") { const x = BigInt(a as string), y = BigInt(b as string); return x < y ? -1 : x > y ? 1 : 0; }
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  };
  return {
    async query(text: string, params: unknown[] = []) {
      log.push(text);
      const tm = text.match(/"s"\.(serving_map_\w+)/);
      const rows = tm ? state.fx[TABLE[tm[1]]] : [];
      if (/IS DISTINCT FROM \$1/.test(text)) {
        return { rows: [{ n: String(rows.length), other: String(rows.filter((r) => r.source_version !== params[0]).length) }] };
      }
      if (/built_at::text/.test(text)) return { rows: rows.slice(0, 1).map((r) => ({ built_at: r.built_at })) };
      if (/SELECT source_version FROM/.test(text)) return { rows: rows.slice(0, 1).map((r) => ({ source_version: r.source_version })) };
      if (/= ANY\(\$1::bigint\[\]\) AND source_version = \$2/.test(text)) {
        const want = new Set(params[0] as string[]);
        return { rows: rows.filter((r) => want.has(String(r.premise_id)) && r.source_version === params[1]) };
      }
      const fm = text.match(/WHERE (premise_number|account_number|customer_id) = \$1 ORDER BY premise_id LIMIT (\d+)/);
      if (fm) return { rows: rows.filter((r) => r[fm[1]] === params[0]).slice(0, Number(fm[2])).map((r) => ({ premise_id: r.premise_id, source_version: r.source_version })) };
      const km = text.match(/ORDER BY (\w+) LIMIT (\d+)/);
      if (km) {
        const [, key, lim] = km;
        let sorted = [...rows].sort((a, b) => cmp(key)(a[key], b[key]));
        if (/WHERE \w+ > \$1/.test(text)) sorted = sorted.filter((r) => cmp(key)(r[key], params[0]) > 0);
        return { rows: sorted.slice(0, Number(lim)) };
      }
      throw new Error(`fake db: unexpected statement ${text}`);
    },
  };
}

const status = (v: string | null) => async (): Promise<ServingStatus> =>
  ({ lakebase: v ? { source_version: v, built_at: null } : null });

function res() {
  const r = { statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string>, ended: false };
  const out = {
    status(c: number) { r.statusCode = c; return out; },
    json(b: unknown) { r.body = b; r.ended = true; return out; },
    setHeader(k: string, v: string) { r.headers[k.toLowerCase()] = v; },
    end(b?: unknown) { if (b !== undefined) r.body = b; r.ended = true; return out; },
  };
  return { r, out: out as unknown as Response };
}
const req = (headers: Record<string, string> = {}, body?: unknown) => ({ headers, body }) as unknown as Request;

// ────────────────────────────────── format ──────────────────────────────────

describe("territory format", () => {
  it("round-trips every type, nulls, dictionaries and transforms", () => {
    const n = 1003;
    const u16 = new Uint16Array(n).map((_, i) => (i * 37) % 65536);
    const rising = new Uint32Array(n).map((_, i) => i * 3 + (i % 2));
    const f32 = new Float32Array(n).map((_, i) => (i % 5 ? i / 7 : NaN));
    const f64 = new Float64Array(n).map((_, i) => Date.UTC(2026, 0, 1) + i * 1000.5);
    const u64 = new BigUint64Array(n).map((_, i) => 0x8a2a1072b59ffffn + BigInt(i) * 4096n);
    const ints = intColumn("ints", Array.from({ length: n }, (_, i) => (i % 9 ? i - 500 : null)));
    const codes = new Uint8Array(n).map((_, i) => i % 3);
    const cols: ColumnInput[] = [
      { name: "u16", type: "u16", data: u16, transforms: ["shuffle"] },
      { name: "rising", type: "u32", data: rising, transforms: ["delta", "shuffle"] },
      { name: "rising_delta_only", type: "u32", data: rising, transforms: ["delta"] },
      { name: "f32", type: "f32", data: f32, transforms: ["shuffle"] },
      { name: "f64", type: "f64", data: f64 },
      { name: "u64", type: "u64", data: u64, transforms: ["shuffle"] },
      ints,
      { name: "code", type: "u8", data: codes, dict: "d" },
    ];
    const buf = encodeTerritory(
      { source_version: "v", built_at: null, bbox: { south: 0, north: 1, west: 0, east: 1 }, dicts: { d: ["a", "b"] } },
      { t: { rows: n, columns: cols }, empty: { rows: 0, columns: [intColumn("x", [])] } },
    );
    // Decode from an unaligned copy too (a fetch body needn't start at 8).
    const shifted = new Uint8Array(buf.length + 3);
    shifted.set(buf, 3);
    for (const b of [buf, shifted.subarray(3)]) {
      const dt = decodeTerritory(b);
      const t = dt.tables.t;
      expect(Array.from(t.cols.u16 as Uint16Array)).toEqual(Array.from(u16));
      expect(Array.from(t.cols.rising as Uint32Array)).toEqual(Array.from(rising));
      expect(Array.from(t.cols.rising_delta_only as Uint32Array)).toEqual(Array.from(rising));
      expect(Array.from(t.cols.f32 as Float32Array).map((x) => (Number.isNaN(x) ? "NaN" : x))).toEqual(Array.from(f32).map((x) => (Number.isNaN(x) ? "NaN" : x)));
      expect(Array.from(t.cols.f64 as Float64Array)).toEqual(Array.from(f64));
      expect(Array.from(t.cols.u64 as BigUint64Array)).toEqual(Array.from(u64));
      for (let i = 0; i < n; i++) {
        expect(isNull(t, "ints", i)).toBe(i % 9 === 0);
        if (i % 9) expect((t.cols.ints as Int32Array)[i]).toBe(i - 500);
      }
      expect(codeValue(dt, t, "code", 0)).toBeNull();
      expect(codeValue(dt, t, "code", 1)).toBe("a");
      expect(codeValue(dt, t, "code", 2)).toBe("b");
      expect(dt.tables.empty.rows).toBe(0);
    }
  });

  it("rejects a foreign payload, a length mismatch, delta on a signed type", () => {
    expect(() => decodeTerritory(new Uint8Array(16))).toThrow(/not a territory/);
    const meta = { source_version: "v", built_at: null, bbox: { south: 0, north: 1, west: 0, east: 1 }, dicts: {} };
    expect(() => encodeTerritory(meta, { t: { rows: 2, columns: [{ name: "x", type: "u8", data: new Uint8Array(3) }] } })).toThrow(/3 values for 2 rows/);
    expect(() => encodeTerritory(meta, { t: { rows: 1, columns: [{ name: "x", type: "i32", data: new Int32Array(1), transforms: ["delta"] }] } })).toThrow(/unsigned/);
  });

  it("quantizes lat/lon under 2 m: u16 at a metro extent, u32 when that would be too coarse", () => {
    const n = 10_000;
    const lat = new Float64Array(n).map((_, i) => 41.6 + (i / n) * 0.7 + Math.sin(i) * 1e-4);
    const metro = quantize("lat", lat, 41.6 - 1e-4, 42.3 + 1e-4, M_PER_DEG);
    expect(metro.column.type).toBe("u16");
    const state = quantize("lat", lat, 37, 42.5, M_PER_DEG);
    expect(state.column.type).toBe("u32");
    for (const q of [metro, state]) {
      expect(q.errorM).toBeLessThan(2);
      const buf = encodeTerritory({ source_version: "v", built_at: null, bbox: { south: 0, north: 1, west: 0, east: 1 }, dicts: {} },
        { t: { rows: n, columns: [q.column] } });
      const back = dequantize(decodeTerritory(buf).tables.t, "lat");
      let worst = 0;
      for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(back[i] - lat[i]) * M_PER_DEG);
      expect(worst).toBeLessThanOrEqual(q.errorM + 1e-9);
    }
  });
});

// ────────────────────────────────── builder ─────────────────────────────────

function buildFrom(fx: Fixture) {
  const b = new TerritoryBuilder(fx.premise.length);
  for (const r of fx.premise) b.addPremise(r);
  for (const r of fx.theme) b.addTheme(r);
  for (const r of fx.program) b.addProgram(r);
  for (const r of fx.outage) b.addOutage(r);
  return b.finish({ source_version: "v1", built_at: null });
}

describe("TerritoryBuilder", () => {
  const fx = fixture(500);
  const built = buildFrom(fx);
  const dt = decodeTerritory(built.payload);
  const p = dt.tables[T_PREMISE];
  const byId = new Map(fx.premise.map((r) => [String(r.premise_id), r]));
  const rowOf = new Map(Array.from(built.premiseIds, (id, i) => [id.toString(), i]));

  it("holds every premise once, spatially sorted, with no string keys in the payload", () => {
    expect(p.rows).toBe(500);
    expect(new Set(Array.from(built.premiseIds, String)).size).toBe(500);
    const cells = dt.tables[h3Table(9)].cols.cell as BigUint64Array;
    const c9 = p.cols.h3_res9 as Uint32Array;
    for (let i = 1; i < p.rows; i++) expect(cells[c9[i] - 1] >= cells[c9[i - 1] - 1]).toBe(true);
    // Coarser cells are each point's own (not always its res-9 cell's
    // parent), so their codes only mostly rise; they still decode exactly.
    for (const res of [5, 6, 7, 8]) {
      const c = p.cols[`h3_res${res}`] as Uint32Array;
      for (let i = 0; i < p.rows; i++) {
        expect(cellHex(dt, res, c, i)).toBe(BigInt(byId.get(built.premiseIds[i].toString())![`h3_res${res}`] as string).toString(16));
      }
    }
    const text = new TextDecoder("latin1").decode(built.payload);
    expect(text).not.toContain("P-1");
    expect(text).not.toContain("A-1");
  });

  it("decodes each premise to its source values", () => {
    const lat = dequantize(p, "lat");
    for (let i = 0; i < p.rows; i++) {
      const r = byId.get(built.premiseIds[i].toString())!;
      expect(Math.abs(lat[i] - (r.latitude as number)) * M_PER_DEG).toBeLessThan(2);
      expect(cellHex(dt, 7, p.cols.h3_res7 as Uint32Array, i)).toBe(BigInt(r.h3_res7 as string).toString(16));
      expect(codeValue(dt, p, "engagement_tier", i)).toBe(r.engagement_tier);
      PREMISE_FLAGS.forEach((c, b) => expect(((p.cols.flags as Uint8Array)[i] >> b) & 1).toBe(r[c] ? 1 : 0));
      expect(isNull(p, "digital_adoption_score", i)).toBe(r.digital_adoption_score === null);
      expect((p.cols.recent_outage_minutes_90d as Uint16Array)[i]).toBe(Number(r.recent_outage_minutes_90d));
      const pc = (p.cols.p_complaint_30d as Float32Array)[i];
      if (r.p_complaint_30d === null) expect(Number.isNaN(pc)).toBe(true); else expect(pc).toBe(r.p_complaint_30d);
    }
  });

  it("lists only customers with more than one premise, and child rows point at their premise", () => {
    const sh = dt.tables[T_SHARED];
    const multi = fx.premise.filter((r) => r.customer_id === "1001");
    expect(sh.rows).toBe(multi.length);
    expect(new Set(Array.from(sh.cols.customer as Uint8Array)).size).toBe(1);
    const th = dt.tables[T_THEME];
    expect(th.rows).toBe(fx.theme.length);
    for (let k = 0; k < th.rows; k++) {
      const row = (th.cols.row as Uint32Array)[k];
      const sub = codeValue(dt, th, "theme", k);
      expect(fx.theme.some((t) => t.premise_id === built.premiseIds[row].toString() && t.sub_category === sub)).toBe(true);
    }
    const pr = dt.tables[T_PROGRAM];
    expect(pr.rows).toBe(fx.program.length);
    for (let k = 1; k < pr.rows; k++) expect((pr.cols.row as Uint32Array)[k]).toBeGreaterThanOrEqual((pr.cols.row as Uint32Array)[k - 1]);
    const ou = dt.tables[T_OUTAGE];
    expect(ou.rows).toBe(fx.outage.length);
    for (let k = 0; k < ou.rows; k++) {
      const row = (ou.cols.row as Uint32Array)[k];
      expect(byId.get(built.premiseIds[row].toString())!.is_currently_out).toBe(true);
      const etr = (ou.cols.estimated_restoration_at as Float64Array)[k];
      expect(Number.isNaN(etr) || etr === Date.UTC(2026, 10, 7, 14)).toBe(true);
    }
    expect(rowOf.size).toBe(500);
  });

  it("refuses a child row whose premise isn't in the territory, and duplicate premises", () => {
    const b = new TerritoryBuilder(1);
    b.addPremise(premiseRow(1));
    b.addTheme({ ...fx.theme[0], premise_id: "42" });
    expect(() => b.finish({ source_version: "v", built_at: null })).toThrow(/not in the territory/);
    const d = new TerritoryBuilder(2);
    d.addPremise(premiseRow(1));
    d.addPremise(premiseRow(1));
    expect(() => d.finish({ source_version: "v", built_at: null })).toThrow(/duplicate/);
  });
});

function cellHex(dt: ReturnType<typeof decodeTerritory>, res: number, codes: Uint32Array, i: number) {
  return (dt.tables[h3Table(res)].cols.cell as BigUint64Array)[codes[i] - 1].toString(16);
}

// ───────────────────────────────── endpoint ─────────────────────────────────

function deps(state: { fx: Fixture; version: string | null }, extra: Partial<TerritoryDeps> = {}, log: string[] = []): TerritoryDeps {
  return {
    db: fakeDb(state, log), schema: "s", batch: 7,
    status: async () => (await status(state.version)()), ...extra,
  };
}

async function get(cache: ReturnType<typeof territoryCache>, headers: Record<string, string> = { "accept-encoding": "br, gzip" }) {
  const { r, out } = res();
  await territoryHandler(cache)(req(headers), out);
  return r;
}

describe("GET /api/map/territory", () => {
  it("serves brotli or gzip (406 for neither), with the build's ETag, and a 304 on revisit", async () => {
    const state = { fx: fixture(60), version: "v1" };
    const cache = territoryCache(deps(state));
    const r1 = await get(cache);
    expect(r1.statusCode).toBe(200);
    expect(r1.headers["content-encoding"]).toBe("br");
    expect(r1.headers.etag).toBe(etagFor("v1"));
    expect(r1.headers["cache-control"]).toBe("private, no-cache");
    const dt = decodeTerritory(brotliDecompressSync(r1.body as Buffer));
    expect(dt.header.source_version).toBe("v1");
    expect(dt.tables[T_PREMISE].rows).toBe(60);

    const gz = await get(cache, { "accept-encoding": "gzip" });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(decodeTerritory(gunzipSync(gz.body as Buffer)).tables[T_PREMISE].rows).toBe(60);
    expect((await get(cache, {})).statusCode).toBe(406);
    expect((await get(cache, { "accept-encoding": "identity" })).statusCode).toBe(406);

    for (const inm of [etagFor("v1"), `"v1.1"`, `"other", ${etagFor("v1")}`, "*"]) {
      const r = await get(cache, { "if-none-match": inm, "accept-encoding": "br" });
      expect(r.statusCode).toBe(304);
      expect(r.body).toBeUndefined();
    }
    expect((await get(cache, { "if-none-match": etagFor("v0"), "accept-encoding": "gzip" })).statusCode).toBe(200);
  });

  it("pages every table by its key (more rows than one batch)", async () => {
    const log: string[] = [];
    const state = { fx: fixture(50), version: "v1" };
    const cache = territoryCache(deps(state, {}, log));
    await get(cache);
    const pages = log.filter((t) => /serving_map_premise_v1 (WHERE premise_id > \$1 )?ORDER BY premise_id LIMIT 7/.test(t));
    expect(pages.length).toBe(Math.ceil(50 / 7) + (50 % 7 === 0 ? 1 : 0));
  });

  it("shares one build between concurrent requests", async () => {
    const log: string[] = [];
    const state = { fx: fixture(40), version: "v1" };
    const cache = territoryCache(deps(state, {}, log));
    const rs = await Promise.all([get(cache), get(cache), get(cache)]);
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
    // One build = one first page of the premise table.
    expect(log.filter((t) => /FROM "s"\.serving_map_premise_v1 ORDER BY premise_id LIMIT/.test(t)).length).toBe(1);
  });

  it("keeps serving the previous build while a new version builds, then swaps", async () => {
    const state = { fx: fixture(30, "v1"), version: "v1" };
    const cache = territoryCache(deps(state));
    expect((await get(cache)).headers.etag).toBe(etagFor("v1"));
    state.fx = fixture(31, "v2");
    state.version = "v2";
    const during = await get(cache);
    expect(during.headers.etag).toBe(etagFor("v1"));
    // Let the background build finish.
    await new Promise((r) => setTimeout(r, 50));
    const after = await get(cache);
    expect(after.headers.etag).toBe(etagFor("v2"));
    expect(decodeTerritory(brotliDecompressSync(after.body as Buffer)).tables[T_PREMISE].rows).toBe(31);
  });

  it("forVersion waits for the build a client was already served (another replica had it)", async () => {
    const state = { fx: fixture(30, "v1"), version: "v1" };
    const cache = territoryCache(deps(state));
    await cache.get();
    state.fx = fixture(31, "v2");
    state.version = "v2";
    // get() alone would answer v1 while v2 builds; forVersion("v2") waits for it.
    const c = await cache.forVersion("v2");
    expect(c.version).toBe("v2");
    expect(c.rows).toBe(31);
    // A version nobody is building: whatever is served.
    expect((await cache.forVersion("v9")).version).toBe("v2");
  });

  it("refuses to mix builds: a table on another version fails the build (503 first, previous build kept after)", async () => {
    let t = 0;
    const state = { fx: fixture(20, "v1"), version: "v1" };
    state.fx.program = state.fx.program.map((r) => ({ ...r, source_version: "v0" }));
    const cache = territoryCache(deps(state, { now: () => t }));
    const r = await get(cache);
    expect(r.statusCode).toBe(503);
    expect(r.body).toMatchObject({ reason: "sync_in_progress" });
    // Within RETRY_MS: the same failure, no new build.
    t = 10_000;
    expect((await get(cache)).statusCode).toBe(503);
    // Past RETRY_MS, with the sync finished: builds.
    t = 40_000;
    state.fx = fixture(20, "v1");
    expect((await get(cache)).statusCode).toBe(200);
    // A later skewed version: previous build keeps serving.
    state.version = "v2";
    state.fx = fixture(20, "v2");
    state.fx.theme = state.fx.theme.map((x) => ({ ...x, source_version: "v1" }));
    t = 80_000;
    const kept = await get(cache);
    await new Promise((res) => setTimeout(res, 20));
    expect(kept.headers.etag).toBe(etagFor("v1"));
    expect((await get(cache)).headers.etag).toBe(etagFor("v1"));
  });

  it("keeps serving its build through a status blip", async () => {
    const state = { fx: fixture(15), version: "v1" };
    let blip = false;
    const d = deps(state);
    const db = d.db;
    const cache = territoryCache({
      ...d,
      status: async () => { if (blip) throw new Error("status timeout"); return status("v1")(); },
      db: { query: (t, p) => (blip && /SELECT source_version FROM/.test(t) ? Promise.reject(new Error("timeout")) : db.query(t, p)) },
    });
    expect((await get(cache)).statusCode).toBe(200);
    blip = true;
    const r = await get(cache);
    expect(r.statusCode).toBe(200);
    expect(r.headers.etag).toBe(etagFor("v1"));
  });

  it("answers mode: server above the row cap", async () => {
    const state = { fx: fixture(25), version: "v1" };
    const cache = territoryCache(deps(state, { maxRows: 24 }));
    const r = await get(cache);
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ mode: "server", source_version: "v1", rows: 25 });
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("uses the premise table's build when there is no sync marker yet", async () => {
    const state = { fx: fixture(10, "v7"), version: null as string | null };
    const r = await get(territoryCache(deps(state)));
    expect(r.headers.etag).toBe(etagFor("v7"));
  });

  it("is unavailable (503) with no build at all", async () => {
    const state = { fx: { premise: [], theme: [], program: [], outage: [] } as Fixture, version: null as string | null };
    expect((await get(territoryCache(deps(state)))).statusCode).toBe(503);
  });

  it("rejects a bad schema name", () => {
    expect(() => territoryCache({ db: fakeDb({ fx: fixture(1) }), schema: "s; drop", status: status("v1") })).toThrow(/Invalid serving schema/);
  });
});

describe("POST /api/map/rows", () => {
  async function setup() {
    const state = { fx: fixture(40), version: "v1" };
    const cache = territoryCache(deps(state));
    const r = await get(cache);
    const dt = decodeTerritory(brotliDecompressSync(r.body as Buffer));
    return { cache, dt, state };
  }
  async function post(cache: ReturnType<typeof territoryCache>, body: unknown) {
    const { r, out } = res();
    await rowsHandler(cache)(req({}, body), out);
    return r;
  }

  it("resolves row indexes to the premise's string keys, in order", async () => {
    const { cache, state } = await setup();
    const c = cache.peek()!;
    if (c.mode !== "browser") throw new Error("expected a browser build");
    const rows = [5, 0, 5, 39];
    const r = await post(cache, { source_version: "v1", rows });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(String(r.body)) as { premise_number: string[]; account_number: string[]; customer_id: string[]; source_version: string };
    expect(body.source_version).toBe("v1");
    rows.forEach((row, k) => {
      const src = state.fx.premise.find((p) => p.premise_id === c.premiseIds[row].toString())!;
      expect(body.premise_number[k]).toBe(src.premise_number);
      expect(body.account_number[k]).toBe(src.account_number);
      expect(body.customer_id[k]).toBe(src.customer_id);
    });
  });

  it("409s an older build's rows and 400s bad input", async () => {
    const { cache } = await setup();
    const stale = await post(cache, { source_version: "v0", rows: [1] });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toEqual({ reason: "version_changed", source_version: "v1" });
    for (const rows of [[-1], [40], [1.5], "1", Array(100_001).fill(0)]) {
      expect((await post(cache, { source_version: "v1", rows })).statusCode).toBe(400);
    }
  });

  it("builds on demand on a replica that hasn't served the territory yet", async () => {
    const cache = territoryCache(deps({ fx: fixture(5), version: "v1" }));
    expect((await post(cache, { source_version: "v1", rows: [0] })).statusCode).toBe(200);
  });

  it("409s once Lakebase holds another build, rather than answering with its keys", async () => {
    const { cache, state } = await setup();
    // The sync swaps the premise table; the marker (and the cache) still say v1.
    state.fx.premise = state.fx.premise.map((r) => ({ ...r, source_version: "v2" }));
    const r = await post(cache, { source_version: "v1", rows: [0, 1] });
    expect(r.statusCode).toBe(409);
    expect(r.body).toEqual({ reason: "version_changed", source_version: "v1" });
  });

  it("503s when Lakebase has no build", async () => {
    const cache = territoryCache(deps({ fx: { premise: [], theme: [], program: [], outage: [] }, version: null }));
    expect((await post(cache, { source_version: "v1", rows: [0] })).statusCode).toBe(503);
  });
});

describe("POST /api/map/find", () => {
  async function setup() {
    const state = { fx: fixture(40), version: "v1" };
    const cache = territoryCache(deps(state));
    await get(cache);
    const c = cache.peek()!;
    if (c.mode !== "browser") throw new Error("expected a browser build");
    return { cache, c, state };
  }
  async function post(cache: ReturnType<typeof territoryCache>, body: unknown) {
    const { r, out } = res();
    await findHandler(cache)(req({}, body), out);
    return r;
  }
  const rowsOf = (c: { premiseIds: BigInt64Array }, ids: unknown[]) =>
    ids.map((id) => c.premiseIds.findIndex((x) => x.toString() === id)).sort((a, b) => a - b);

  it("finds the rows holding a premise, an account or a customer", async () => {
    const { cache, c, state } = await setup();
    const p = state.fx.premise[12];
    for (const key of ["premise_number", "account_number"] as const) {
      const r = await post(cache, { source_version: "v1", [key]: p[key] });
      expect(r.statusCode).toBe(200);
      expect(r.body).toEqual({ source_version: "v1", rows: rowsOf(c, [p.premise_id]), truncated: false });
    }
    // customer 1001 holds every seventh premise (a multi-premise customer).
    const shared = state.fx.premise.filter((x) => x.customer_id === "1001");
    expect(shared.length).toBeGreaterThan(1);
    const r = await post(cache, { source_version: "v1", customer_id: "1001" });
    expect((r.body as { rows: number[] }).rows).toEqual(rowsOf(c, shared.map((x) => x.premise_id)));
    expect((await post(cache, { source_version: "v1", premise_number: "P-none" })).body).toEqual({ source_version: "v1", rows: [], truncated: false });
  });

  it("409s an older build or rows of another build, 400s bad input", async () => {
    const { cache, state } = await setup();
    expect((await post(cache, { source_version: "v0", premise_number: "P-1" })).statusCode).toBe(409);
    for (const body of [{}, { premise_number: "P-1", account_number: "A-1" }, { premise_number: 7 }, { premise_number: "" }, { owner: "x" }]) {
      expect((await post(cache, { source_version: "v1", ...body })).statusCode).toBe(400);
    }
    state.fx.premise = state.fx.premise.map((r) => ({ ...r, source_version: "v2" }));
    expect((await post(cache, { source_version: "v1", premise_number: "P-1" })).statusCode).toBe(409);
  });
});
