// The map territory endpoint.
//
// GET /api/map/territory: every occupied premise's map attributes as one
// binary payload (client/src/map/territoryFormat.ts), built from the
// serving_map_*_v1 tables in Lakebase once per data build, kept in memory
// compressed (brotli and gzip), served with ETag = the build. The browser
// aggregates cells and draws dots from it.
//
// POST /api/map/rows {source_version, rows}: payload row indexes → string keys
// (premise_number, account_number, customer_id), which the bulk payload never
// carries. At most MAX_ROWS_PER_CALL rows per call; rows of a build Lakebase
// no longer holds are a 409, like a stale source_version.
//
// POST /api/map/find {source_version, premise_number | account_number |
// customer_id}: the reverse, one key → the rows holding it (a drill opened
// from a list, a pivot to another premise). Same version rules.
//
// Builds:
// - A build reads the version lakebase_sync_state names (the entity routes'
//   rule). Each table's rows must all carry that version, checked before
//   and after reading it, so a table the sync swaps mid-read fails the build
//   instead of mixing builds. A failed build keeps the previous payload
//   serving; the next attempt waits RETRY_MS.
// - Concurrent requests share one build. A newer version is built in the
//   background while the previous one keeps serving.
// - Above map_territory_max_rows (MAP_TERRITORY_MAX_ROWS) the answer is
//   {mode: "server"}: the client stays on the warehouse map routes.
import { promisify } from "node:util";
import { brotliCompress, constants as zc, gzip } from "node:zlib";
import type { Application, Request, Response } from "express";
import { TERRITORY_FORMAT } from "../client/src/map/territoryFormat";
import { BROTLI_QUALITY, type BuiltTerritory, GZIP_LEVEL, SOURCE_COLUMNS, SOURCE_TABLES, TerritoryBuilder } from "./territoryBuild";
import { acceptsEncoding, sendJson } from "./compressJson";
import { type LakebaseQueryable, type ServingStatus, queryWithRetry } from "./entityPlugin";
import { withTimeout } from "./withTimeout";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
export const DEFAULT_MAX_ROWS = 1_500_000;
export const MAX_ROWS_PER_CALL = 100_000;
// Rows per keyset statement: well inside the pool's 2 s statement_timeout.
export const BATCH = 50_000;
// Ids per lookup statement in /api/map/rows.
export const LOOKUP_BATCH = 10_000;
export const RETRY_MS = 30_000;
// One statement never holds a request longer than this (pool connect + statement_timeout + margin).
const STATEMENT_TIMEOUT_MS = 7_500;

export class SyncSkewError extends Error {}
export class VersionChangedError extends Error {}
export class NoBuildError extends Error {}

// Keyset column per table: its primary key (serving_manifest.json).
const KEYSET: Record<keyof typeof SOURCE_TABLES, string> = {
  premise: "premise_id", theme: "premise_theme_key", program: "premise_program_key", outage: "impact_id",
};

export interface Territory {
  mode: "browser";
  version: string;
  builtAt: string | null;
  rows: number;
  etag: string;
  br: Buffer;
  gz: Buffer;
  premiseIds: BigInt64Array;
  rowOf: (premiseId: bigint) => number;
  h3: BuiltTerritory["h3"];
  // Uncompressed payload bytes (the client's loading progress).
  rawBytes: number;
  buildMs: number;
}
export interface ServerMode { mode: "server"; version: string; rows: number }
type Current = Territory | ServerMode;

export interface TerritoryDeps {
  db: LakebaseQueryable;
  schema: string;
  status: () => Promise<ServingStatus>;
  maxRows?: number;
  now?: () => number;
  batch?: number; // rows per keyset statement (tests page small fixtures)
}

export const etagFor = (version: string) => `W/"${version}.${TERRITORY_FORMAT}"`;

// The territory cache: one current payload, at most one build in flight.
export function territoryCache(deps: TerritoryDeps) {
  const { db, schema } = deps;
  if (!IDENT_RE.test(schema)) throw new Error(`Invalid serving schema: ${schema}`);
  const now = deps.now ?? (() => Date.now());
  const maxRows = deps.maxRows ?? DEFAULT_MAX_ROWS;
  const batch = deps.batch ?? BATCH;
  const t = (k: keyof typeof SOURCE_TABLES) => `"${schema}".${SOURCE_TABLES[k]}`;
  const q = async (text: string, params: unknown[] = []) =>
    (await withTimeout(queryWithRetry(db, text, params), STATEMENT_TIMEOUT_MS, "lakebase")).rows;

  let current: Current | null = null;
  let building: Promise<Current> | null = null;
  let lastFailAt = -Infinity;
  let lastError: unknown = null;

  // The table's row count, provided every row carries this build.
  async function expectAll(k: keyof typeof SOURCE_TABLES, version: string): Promise<number> {
    const [r] = await q(
      `SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE source_version IS DISTINCT FROM $1) AS other FROM ${t(k)}`, [version]);
    if (Number(r?.other ?? 0) > 0) throw new SyncSkewError(`${SOURCE_TABLES[k]} holds another build than ${version}`);
    return Number(r?.n ?? 0);
  }

  // Every row of one table, in keyset batches, version-checked around the read.
  async function readTable(k: keyof typeof SOURCE_TABLES, version: string, onRow: (r: Record<string, unknown>) => void, checked = false) {
    if (!checked) await expectAll(k, version);
    const key = KEYSET[k];
    const cols = [...new Set([key, ...SOURCE_COLUMNS[k]])].join(", ");
    let after: unknown = null;
    for (;;) {
      const rows = after === null
        ? await q(`SELECT ${cols} FROM ${t(k)} ORDER BY ${key} LIMIT ${batch}`)
        : await q(`SELECT ${cols} FROM ${t(k)} WHERE ${key} > $1 ORDER BY ${key} LIMIT ${batch}`, [after]);
      for (const r of rows) onRow(r);
      if (rows.length < batch) break;
      after = rows[rows.length - 1][key];
    }
    await expectAll(k, version);
  }

  async function build(version: string): Promise<Current> {
    const started = now();
    // The count is only trusted once every row is this build's.
    const count = await expectAll("premise", version);
    if (count > maxRows) return { mode: "server", version, rows: count };
    if (count === 0) throw new NoBuildError("serving_map_premise_v1 is empty");
    const b = new TerritoryBuilder(count);
    await readTable("premise", version, (r) => b.addPremise(r), true);
    if (b.count !== count) throw new SyncSkewError(`premise rows changed during the read (${count} → ${b.count})`);
    await readTable("theme", version, (r) => b.addTheme(r));
    await readTable("program", version, (r) => b.addProgram(r));
    await readTable("outage", version, (r) => b.addOutage(r));
    const [{ built_at }] = await q(`SELECT built_at::text AS built_at FROM ${t("premise")} LIMIT 1`);
    const built = b.finish({ source_version: version, built_at: (built_at as string) ?? null });
    const [br, gz] = await Promise.all([
      brotliAsync(built.payload, { params: { [zc.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zc.BROTLI_PARAM_SIZE_HINT]: built.payload.length } }),
      gzipAsync(built.payload, { level: GZIP_LEVEL }),
    ]);
    return {
      mode: "browser", version, builtAt: (built_at as string) ?? null, rows: built.rows, etag: etagFor(version),
      br, gz, premiseIds: built.premiseIds, rowOf: built.rowOf, h3: built.h3, rawBytes: built.payload.length, buildMs: now() - started,
    };
  }

  // The build to serve: the sync marker's, or (no marker yet) the premise table's.
  async function targetVersion(): Promise<string> {
    const s = await deps.status().catch(() => null);
    const v = s?.lakebase?.source_version;
    if (v) return v;
    const [r] = await q(`SELECT source_version FROM ${t("premise")} LIMIT 1`);
    if (!r?.source_version) throw new NoBuildError("no serving build in Lakebase yet");
    return String(r.source_version);
  }

  function startBuild(version: string): Promise<Current> {
    building ??= build(version)
      .then((c) => {
        current = c;
        lastError = null;
        if (c.mode === "browser") {
          console.log(`[map/territory] built ${c.version}: ${c.rows} premises, br ${c.br.length} B, gzip ${c.gz.length} B in ${c.buildMs} ms`);
        } else {
          console.log(`[map/territory] ${c.version}: ${c.rows} premises > ${maxRows}, map stays on the warehouse routes`);
        }
        return c;
      })
      .catch((e) => {
        lastFailAt = now();
        lastError = e;
        console.error(`[map/territory] build ${version} failed: ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      })
      .finally(() => { building = null; });
    return building;
  }

  const cache = {
    // The payload to serve now. Waits for a build only when there is none yet.
    async get(): Promise<Current> {
      let version: string;
      try {
        version = await targetVersion();
      } catch (e) {
        // A status blip: keep serving the build already held.
        if (current) return current;
        throw e;
      }
      if (current && current.version === version) return current;
      const retryOk = now() - lastFailAt >= RETRY_MS;
      if (current) {
        // Serve the previous build while the new one builds.
        if (retryOk && !building) startBuild(version).catch(() => {});
        return current;
      }
      if (building) return building;
      if (!retryOk) throw lastError ?? new NoBuildError("territory build failed");
      return startBuild(version);
    },
    peek: () => current,
    // Build `version` if it's the one being built (a client served by a
    // replica that has it already), else whatever get() serves.
    async forVersion(version: string): Promise<Current> {
      const c = await cache.get();
      if (c.version === version || !building) return c;
      const b = await building.catch(() => null);
      return b && b.version === version ? b : (current ?? c);
    },
    // Keys for rows of build c, read from that build only: once Lakebase
    // holds another build, the answer is VersionChangedError (409).
    async keys(c: Territory, rows: number[]) {
      const ids = rows.map((r) => c.premiseIds[r].toString());
      const unique = [...new Set(ids)];
      const found = new Map<string, Record<string, unknown>>();
      const chunks: string[][] = [];
      for (let i = 0; i < unique.length; i += LOOKUP_BATCH) chunks.push(unique.slice(i, i + LOOKUP_BATCH));
      // Two lookups at a time: bounded latency without taking the pool.
      for (let i = 0; i < chunks.length; i += 2) {
        const got = await Promise.all(chunks.slice(i, i + 2).map((chunk) => q(
          `SELECT premise_id::text AS premise_id, premise_number, account_number, customer_id ` +
          `FROM ${t("premise")} WHERE premise_id = ANY($1::bigint[]) AND source_version = $2`, [chunk, c.version])));
        for (const r of got.flat()) found.set(String(r.premise_id), r);
      }
      if (found.size < unique.length) {
        // Every row of the build has a premise, so a miss means the table moved on.
        throw new VersionChangedError(`serving_map_premise_v1 no longer holds build ${c.version}`);
      }
      const pick = (col: string) => ids.map((id) => (found.get(id)?.[col] as string | undefined) ?? null);
      return { source_version: c.version, premise_number: pick("premise_number"), account_number: pick("account_number"), customer_id: pick("customer_id") };
    },
    // Rows of build c holding one key (ascending), at most MAX_FIND_ROWS
    // (truncated: true past that). Rows carrying another build are
    // VersionChangedError; a key no premise holds is [].
    async find(c: Territory, key: FindKey, value: string): Promise<{ rows: number[]; truncated: boolean }> {
      const got = await q(
        `SELECT premise_id::text AS premise_id, source_version FROM ${t("premise")} WHERE ${key} = $1 ` +
        `ORDER BY premise_id LIMIT ${MAX_FIND_ROWS + 1}`, [value]);
      const truncated = got.length > MAX_FIND_ROWS;
      if (truncated) got.length = MAX_FIND_ROWS;
      const rows: number[] = [];
      for (const r of got) {
        const row = c.rowOf(BigInt(String(r.premise_id)));
        if (r.source_version !== c.version || row < 0) {
          throw new VersionChangedError(`serving_map_premise_v1 no longer holds build ${c.version}`);
        }
        rows.push(row);
      }
      return { rows: rows.sort((a, b) => a - b), truncated };
    },
  };
  return cache;
}

export type TerritoryCache = ReturnType<typeof territoryCache>;

export const FIND_KEYS = ["premise_number", "account_number", "customer_id"] as const;
export type FindKey = (typeof FIND_KEYS)[number];
// A customer's premises, an account's: a handful. Bounds a pathological key.
const MAX_FIND_ROWS = 10_000;

function noneMatch(req: Request, etag: string): boolean {
  const h = req.headers["if-none-match"];
  if (!h) return false;
  const strip = (s: string) => s.trim().replace(/^W\//, "");
  return String(h).split(",").some((t) => t.trim() === "*" || strip(t) === strip(etag));
}

export function territoryHandler(cache: TerritoryCache) {
  return async (req: Request, res: Response) => {
    const started = Date.now();
    let c: Current;
    try {
      c = await cache.get();
    } catch (e) {
      const reason = e instanceof SyncSkewError ? "sync_in_progress" : "unavailable";
      res.setHeader("Cache-Control", "no-store");
      res.status(503).json({ error: "Territory unavailable.", reason });
      return;
    }
    if (c.mode === "server") {
      res.setHeader("Cache-Control", "no-store");
      res.json({ mode: "server", source_version: c.version, rows: c.rows });
      return;
    }
    res.setHeader("ETag", c.etag);
    res.setHeader("Cache-Control", "private, no-cache");
    res.setHeader("Vary", "Accept-Encoding");
    if (noneMatch(req, c.etag)) { res.status(304).end(); return; }
    let body: Buffer;
    if (acceptsEncoding(req, "br")) { body = c.br; res.setHeader("Content-Encoding", "br"); }
    else if (acceptsEncoding(req, "gzip")) { body = c.gz; res.setHeader("Content-Encoding", "gzip"); }
    else {
      // Every browser accepts gzip; unzipping ~20 MB per request isn't worth serving the rest.
      res.status(406).json({ error: "Accept-Encoding must allow br or gzip." });
      return;
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(body.length));
    res.setHeader("X-Territory-Version", c.version);
    res.setHeader("X-Territory-Rows", String(c.rows));
    res.setHeader("X-Territory-Raw-Bytes", String(c.rawBytes));
    res.setHeader("Server-Timing", `territory;dur=${Date.now() - started}, build;dur=${c.buildMs}`);
    res.end(body);
  };
}

export function rowsHandler(cache: TerritoryCache) {
  return async (req: Request, res: Response) => {
    const b = (req.body ?? {}) as { source_version?: unknown; rows?: unknown };
    // Builds on demand: a restarted replica answers without a /territory first.
    let c: Current;
    try { c = await cache.get(); } catch { res.status(503).json({ error: "Territory unavailable." }); return; }
    if (c.mode !== "browser") { res.status(503).json({ error: "Territory unavailable." }); return; }
    if (b.source_version !== c.version) {
      res.status(409).json({ reason: "version_changed", source_version: c.version });
      return;
    }
    const rows = b.rows;
    if (!Array.isArray(rows) || rows.length > MAX_ROWS_PER_CALL
      || !rows.every((r) => Number.isInteger(r) && r >= 0 && r < c.rows)) {
      res.status(400).json({ error: `rows must be at most ${MAX_ROWS_PER_CALL} integers in [0, ${c.rows}).` });
      return;
    }
    try {
      await sendJson(req, res, await cache.keys(c, rows as number[]));
    } catch (e) {
      if (e instanceof VersionChangedError) {
        res.status(409).json({ reason: "version_changed", source_version: c.version });
        return;
      }
      console.error("[map/rows] error:", e instanceof Error ? e.message : String(e));
      res.status(503).json({ error: "Lakebase unavailable." });
    }
  };
}

export function findHandler(cache: TerritoryCache) {
  return async (req: Request, res: Response) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    let c: Current;
    try { c = await cache.get(); } catch { res.status(503).json({ error: "Territory unavailable." }); return; }
    if (c.mode !== "browser") { res.status(503).json({ error: "Territory unavailable." }); return; }
    if (b.source_version !== c.version) {
      res.status(409).json({ reason: "version_changed", source_version: c.version });
      return;
    }
    const given = FIND_KEYS.filter((k) => b[k] !== undefined && b[k] !== null);
    const value = given.length === 1 ? b[given[0]] : undefined;
    if (typeof value !== "string" || value.length === 0 || value.length > 64) {
      res.status(400).json({ error: `Give exactly one of ${FIND_KEYS.join(", ")} (a non-empty string).` });
      return;
    }
    try {
      res.json({ source_version: c.version, ...(await cache.find(c, given[0], value)) });
    } catch (e) {
      if (e instanceof VersionChangedError) {
        res.status(409).json({ reason: "version_changed", source_version: c.version });
        return;
      }
      console.error("[map/find] error:", e instanceof Error ? e.message : String(e));
      res.status(503).json({ error: "Lakebase unavailable." });
    }
  };
}

// The territory the map routes serve, for /api/focus/set (a cohort drawn as
// territory rows, and a Genie cohort's rows read back). Null before
// registration or when the routes aren't registered.
let registered: TerritoryCache | null = null;
export function servedTerritory(): TerritoryCache | null { return registered; }

export function registerMapTerritory(
  server: { extend(fn: (app: Application) => void): void },
  deps: TerritoryDeps,
): void {
  let cache: TerritoryCache;
  try {
    const maxRows = Number(process.env.MAP_TERRITORY_MAX_ROWS ?? DEFAULT_MAX_ROWS);
    cache = territoryCache({ ...deps, maxRows: Number.isFinite(maxRows) && maxRows > 0 ? maxRows : DEFAULT_MAX_ROWS });
  } catch (e) {
    console.error(`[map/territory] routes NOT registered: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  registered = cache;
  server.extend((app) => {
    app.get("/api/map/territory", territoryHandler(cache));
    app.post("/api/map/rows", rowsHandler(cache));
    app.post("/api/map/find", findHandler(cache));
  });
}
