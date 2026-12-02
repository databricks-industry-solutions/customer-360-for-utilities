// Offline scale check for the map territory.
//
// Builds the territory payload with the endpoint's encoder from a UC schema
// (the 500k Illinois data), reading the serving_map_*_v1 view bodies through
// the SQL warehouse (read only: nothing is created), then checks the budgets:
// ≤ 6 MB compressed, encode ≤ 10 s, ≤ 100 MB of memory, lat/lon error < 2 m,
// that the payload decodes back to the source values, and the browser's
// aggregation (client/src/map/aggregate.ts) p95 ≤ 16 ms at z8, z10 and z12.
//
//   NODE_OPTIONS=--expose-gc app/node_modules/.bin/tsx scripts/perf/territory_scale.ts \
//     --profile <profile> --warehouse <warehouse-id> \
//     --schema <catalog>.<schema> [--out <out.json>]
//
// Auth is the Databricks CLI's (each statement call shells out to
// `databricks api`); result chunks are presigned EXTERNAL_LINKS. Exits 1 when
// a budget fails.
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zc, gzipSync } from "node:zlib";
import { BROTLI_QUALITY, GZIP_LEVEL, SOURCE_COLUMNS, TerritoryBuilder } from "../../app/server/territoryBuild";
import {
  codeValue, decodeTerritory, dequantize, isNull, M_PER_DEG,
} from "../../app/client/src/map/territoryFormat";
import { PREMISE_FLAGS, PREMISE_INTS, T_PREMISE } from "../../app/client/src/map/territorySchema";
import { type MapQuery, activeOutageCells, cells, prepareTerritory, programCells } from "../../app/client/src/map/aggregate";
import { dotPaint, territoryDots } from "../../app/client/src/map/dots";
import { h3ResolutionForZoom, viewportBounds } from "../../app/client/src/map/viewport";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  if (i > 0) return process.argv[i + 1];
  if (d === undefined) throw new Error(`--${k} is required`);
  return d;
};
const profile = arg("profile"), warehouse = arg("warehouse"), schema = arg("schema");
const out = arg("out", "");
// Source rows are cached here (JSON lines, one file per query) so a re-run
// can re-encode without re-reading the warehouse; --refetch ignores the cache.
const cacheDir = join(arg("cache", "/tmp/territory-scale"), schema);
const refetch = process.argv.includes("--refetch");
if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(schema)) throw new Error("--schema must be catalog.schema");

function api(method: "get" | "post", path: string, body?: unknown): any {
  const args = ["api", method, path, "-p", profile];
  if (body !== undefined) args.push("--json", JSON.stringify(body));
  return JSON.parse(execFileSync("databricks", args, { encoding: "utf8", maxBuffer: 64 << 20 }));
}

// A view's SELECT, with its serving_build stamp replaced by a literal and
// serving_map_premise_v1 (read by the child views) inlined.
function viewBody(name: string): string {
  const sql = readFileSync(join(repo, "src/50_serving/transformations", `${name}.sql`), "utf8");
  let body = sql.split("\nAS\n")[1].trim().replace(/;\s*$/, "");
  body = body.replaceAll("CROSS JOIN ${source_schema}.serving_build b",
    "CROSS JOIN (SELECT 'offline' AS source_version, current_timestamp() AS built_at) b");
  body = body.replaceAll("${source_schema}", schema);
  if (name !== "serving_map_premise_v1") {
    body = body.replace(/\bserving_map_premise_v1\b/g, `(${viewBody("serving_map_premise_v1")})`);
  }
  return body;
}

async function* query(statement: string): AsyncGenerator<Record<string, string | null>> {
  let r = api("post", "/api/2.0/sql/statements", {
    statement, warehouse_id: warehouse, wait_timeout: "30s", format: "JSON_ARRAY", disposition: "EXTERNAL_LINKS",
    on_wait_timeout: "CONTINUE",
  });
  while (["PENDING", "RUNNING"].includes(r.status.state)) {
    await new Promise((res) => setTimeout(res, 2000));
    r = api("get", `/api/2.0/sql/statements/${r.statement_id}`);
  }
  if (r.status.state !== "SUCCEEDED") throw new Error(`${r.status.state}: ${r.status.error?.message}`);
  const cols: string[] = r.manifest.schema.columns.map((c: { name: string }) => c.name);
  let links = r.result?.external_links ?? [];
  for (;;) {
    for (const l of links) {
      const res = await fetch(l.external_link);
      if (!res.ok) throw new Error(`chunk ${l.chunk_index}: HTTP ${res.status}`);
      for (const row of (await res.json()) as (string | null)[][]) {
        const o: Record<string, string | null> = {};
        cols.forEach((c, k) => { o[c] = row[k]; });
        yield o;
      }
    }
    const next = links.at(-1)?.next_chunk_internal_link;
    if (!next) break;
    links = api("get", next).external_links ?? [];
  }
}

const sel = (cols: readonly string[], from: string) => `SELECT ${cols.join(", ")} FROM (${from})`;

// Fetch a query's rows into the cache (once), then stream them from it.
async function cached(name: string, statement: () => string): Promise<() => AsyncGenerator<Record<string, string | null>>> {
  const file = join(cacheDir, `${name}.jsonl`);
  if (refetch || !existsSync(file)) {
    mkdirSync(cacheDir, { recursive: true });
    const w = createWriteStream(file);
    for await (const r of query(statement())) {
      if (!w.write(JSON.stringify(r) + "\n")) await new Promise((res) => w.once("drain", res));
    }
    await new Promise((res) => w.end(res));
  }
  return async function* () {
    for await (const line of createInterface({ input: createReadStream(file) })) if (line) yield JSON.parse(line);
  };
}

function heapMb(): number {
  (globalThis as { gc?: () => void }).gc?.();
  const m = process.memoryUsage();
  return (m.heapUsed + m.arrayBuffers) / 1e6;
}
const mb = (b: number) => +(b / 1e6).toFixed(2);

async function main() {
  const t0 = Date.now();
  if (!(globalThis as { gc?: unknown }).gc) throw new Error("run with NODE_OPTIONS=--expose-gc (memory is measured after a forced GC)");
  const premise = viewBody("serving_map_premise_v1");
  const fetchStart = Date.now();
  const sources = {
    premise: await cached("premise", () => `${sel(SOURCE_COLUMNS.premise, premise)} ORDER BY premise_id`),
    theme: await cached("theme", () => sel(SOURCE_COLUMNS.theme, viewBody("serving_map_premise_theme_v1"))),
    program: await cached("program", () => sel(SOURCE_COLUMNS.program, viewBody("serving_map_premise_program_v1"))),
    outage: await cached("outage", () => sel(SOURCE_COLUMNS.outage, viewBody("serving_map_active_outage_v1"))),
  };
  const fetchMs = Date.now() - fetchStart;
  let count = 0;
  for await (const _ of sources.premise()) count++;
  console.log(`${schema}: ${count} premises`);

  // Build as the endpoint does: rows stream in and are dropped. Memory is the
  // build's working set (builder arrays + payload) over the baseline, measured
  // after finish() while the builder is still alive, i.e. its peak.
  const heap0 = heapMb();
  const builder = new TerritoryBuilder(count);
  let nTheme = 0, nProgram = 0, nOutage = 0;
  const addStart = Date.now();
  for await (const r of sources.premise()) builder.addPremise(r);
  for await (const r of sources.theme()) { builder.addTheme(r); nTheme++; }
  for await (const r of sources.program()) { builder.addProgram(r); nProgram++; }
  for await (const r of sources.outage()) { builder.addOutage(r); nOutage++; }
  const addMs = Date.now() - addStart;
  const encStart = Date.now();
  const built = builder.finish({ source_version: "offline", built_at: null });
  const encodeMs = Date.now() - encStart;
  const buildMb = heapMb() - heap0;
  // The endpoint's levels (server/mapTerritory.ts), plus gzip 9 for comparison.
  const gzStart = Date.now();
  const gz = gzipSync(built.payload, { level: GZIP_LEVEL });
  const gzMs = Date.now() - gzStart;
  const gz9Start = Date.now();
  const gz9 = gzipSync(built.payload, { level: 9 });
  const gz9Ms = Date.now() - gz9Start;
  const brStart = Date.now();
  const br = brotliCompressSync(built.payload, { params: { [zc.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zc.BROTLI_PARAM_SIZE_HINT]: built.payload.length } });
  const brMs = Date.now() - brStart;

  // Where the bytes go: each column gzipped on its own (approximate: the
  // whole payload compresses as one stream).
  const dt = decodeTerritory(built.payload);
  const perColumn: Record<string, { raw_kb: number; gz_kb: number }> = {};
  const hlen = new DataView(built.payload.buffer, built.payload.byteOffset).getUint32(4, true);
  const dataStart = (8 + hlen + 7) & ~7;
  for (const [tn, t] of Object.entries(dt.tables)) {
    for (const [cn, col] of Object.entries(t.cols)) {
      // The column's bytes as stored (after its transforms).
      const at = built.payload.byteOffset + dataStart + t.desc[cn].offset;
      const b = new Uint8Array(built.payload.buffer, at, col.byteLength);
      perColumn[`${tn}.${cn}`] = { raw_kb: Math.round(b.length / 1e3), gz_kb: Math.round(gzipSync(b, { level: 9 }).length / 1e3) };
    }
  }
  const top = Object.entries(perColumn).sort((a, b) => b[1].gz_kb - a[1].gz_kb).slice(0, 15);

  // Round trip: every premise decodes to its source values.
  const p = dt.tables[T_PREMISE];
  const lat = dequantize(p, "lat"), lon = dequantize(p, "lon");
  const rowOf = new Map<string, number>();
  for (let i = 0; i < p.rows; i++) rowOf.set(String(built.premiseIds[i]), i);
  let maxErrM = 0, mismatches = 0;
  const cosLat = Math.cos((Math.max(Math.abs(dt.header.bbox.south), Math.abs(dt.header.bbox.north)) * Math.PI) / 180);
  for await (const r of sources.premise()) {
    const i = rowOf.get(String(r.premise_id));
    if (i === undefined) { mismatches++; continue; }
    const e = Math.max(Math.abs(lat[i] - Number(r.latitude)) * M_PER_DEG, Math.abs(lon[i] - Number(r.longitude)) * M_PER_DEG * cosLat);
    maxErrM = Math.max(maxErrM, e);
    for (const c of PREMISE_INTS) {
      const want = r[c] == null ? null : Number(r[c]);
      const got = isNull(p, c, i) ? null : (p.cols[c] as Uint32Array)[i];
      if (want !== got) mismatches++;
    }
    PREMISE_FLAGS.forEach((c, b) => { if ((((p.cols.flags as Uint8Array)[i] >> b) & 1) !== (r[c] === "true" ? 1 : 0)) mismatches++; });
    if (codeValue(dt, p, "customer_class", i) !== r.customer_class) mismatches++;
    const pc = (p.cols.p_complaint_30d as Float32Array)[i];
    if (r.p_complaint_30d == null ? !Number.isNaN(pc) : pc !== Math.fround(Number(r.p_complaint_30d))) mismatches++;
  }
  const heapMbVal = +buildMb.toFixed(1);

  // Aggregation: the browser's per-camera work at z8, z10 and z12
  // around the centre (1400×900 px viewports), unfiltered and filtered.
  // p95 over warm repetitions (the worker reuses its buffers).
  const prepStart = Date.now();
  const terr = prepareTerritory(built.payload);
  const prepareMs = Date.now() - prepStart;
  const bb = dt.header.bbox;
  const cLat = (bb.south + bb.north) / 2, cLon = (bb.west + bb.east) / 2;
  const vp = (z: number) => viewportBounds(cLat, cLon, z);
  const resFor = h3ResolutionForZoom;
  const time = (f: () => unknown, reps = 25) => {
    for (let i = 0; i < 3; i++) f();
    const ts: number[] = [];
    for (let i = 0; i < reps; i++) { const t1 = performance.now(); f(); ts.push(performance.now() - t1); }
    ts.sort((a, b) => a - b);
    return { p50: +ts[Math.floor(reps / 2)].toFixed(2), p95: +ts[Math.ceil(reps * 0.95) - 1].toFixed(2) };
  };
  const filtered = { customerClasses: ["Residential"], issueFlags: ["payment_stress", "churn_high"] };
  const program = { program_id: terr.program.codeOf.keys().next().value ?? "", customer_segment: "Residential" };
  const aggregation: Record<string, { p50: number; p95: number; rows_in_view?: number }> = {};
  for (const z of [8, 10, 12]) {
    const q: MapQuery = { bounds: vp(z), resolution: resFor(z), grain: "customer" };
    aggregation[`cells_z${z}`] = { ...time(() => cells(terr, q)), rows_in_view: cells(terr, q).rowsInView };
    aggregation[`cells_z${z}_filtered`] = time(() => cells(terr, { ...q, filters: filtered }));
    aggregation[`cells_z${z}_premise_theme`] = time(() => cells(terr, { ...q, grain: "premise", complaintTheme: terr.theme.names[0] }));
    aggregation[`program_z${z}`] = time(() => programCells(terr, q, program));
    aggregation[`active_outage_z${z}`] = time(() => activeOutageCells(terr, q));
    // The whole dot bundle the worker sends (map/dots.ts), with program adoption.
    aggregation[`dots_z${z}`] = time(() => territoryDots(terr, q, program));
    // The main thread's per-bundle paint (colour + radius per dot). The ramp
    // runs once per distinct value, so a stand-in ramp times it fairly.
    const d = territoryDots(terr, q, program);
    const ramp = (v: number): [number, number, number] => [Math.round(v) & 255, 128, 64];
    aggregation[`dot_paint_z${z}`] = { ...time(() => dotPaint(d, {
      field: "recent_complaint_count_90d", min: 0, max: 5, color: ramp, program: null,
      drill: null, selection: null, cohortReady: false, radius: 8,
    })), rows_in_view: d.n };
  }
  // Dots load from z10.5 (POINTS_FETCH_ZOOM); at z8 and z10 every premise is
  // in view, which only the pinned Dots mode draws. Those two have their own
  // budget: worker + main-thread paint within the 50 ms repaint budget.
  const whole = (k: string) => /^dot(s|_paint)_z(8|10)$/.test(k);
  const aggP95 = Math.max(...Object.entries(aggregation).filter(([k]) => !whole(k)).map(([, a]) => a.p95));
  const wholeDotsMs = Math.max(...[8, 10].map((z) => aggregation[`dots_z${z}`].p95 + aggregation[`dot_paint_z${z}`].p95));

  const result = {
    schema, premises: count, theme_rows: nTheme, program_rows: nProgram, outage_rows: nOutage,
    shared_customer_rows: dt.tables.shared_customer.rows,
    raw_mb: mb(built.payload.length), gzip_mb: mb(gz.length), gzip_level: GZIP_LEVEL, gzip9_mb: mb(gz9.length), gzip9_ms: gz9Ms,
    brotli_mb: mb(br.length), brotli_quality: BROTLI_QUALITY,
    bytes_per_premise_raw: +(built.payload.length / count).toFixed(1),
    fetch_ms: fetchMs, add_rows_ms: addMs, encode_ms: encodeMs, gzip_ms: gzMs, brotli_ms: brMs,
    build_memory_mb: heapMbVal,
    lat_lon_max_error_m: +maxErrM.toFixed(3), quantized_bits: p.desc.lat.type,
    round_trip_mismatches: mismatches, prepare_territory_ms: prepareMs, aggregation_max_p95_ms: aggP95, whole_territory_dots_p95_ms: Math.round(wholeDotsMs * 100) / 100,
    total_s: Math.round((Date.now() - t0) / 1000),
  };
  const budgets = {
    compressed_le_6mb: Math.min(gz.length, br.length) <= 6e6,
    // The endpoint also reads Postgres; measured on a dev target.
    rows_encode_compress_le_10s: addMs + encodeMs + gzMs + brMs <= 10_000,
    memory_le_100mb: heapMbVal <= 100,
    lat_lon_error_lt_2m: maxErrM < 2,
    round_trip_exact: mismatches === 0,
    aggregation_p95_le_16ms: aggP95 <= 16,
    whole_territory_dots_le_50ms: wholeDotsMs <= 50,
  };
  const report = { result, budgets, aggregation, largest_columns_gz_kb: Object.fromEntries(top) };
  console.log(JSON.stringify(report, null, 2));
  if (out) writeFileSync(join(repo, out), JSON.stringify(report, null, 2) + "\n");
  if (!Object.values(budgets).every(Boolean)) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
