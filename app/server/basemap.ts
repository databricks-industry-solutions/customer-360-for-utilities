// The self-hosted basemap (docs/basemap-design.md).
//
// The basemap_refresh job writes PMTiles archives and a manifest.json to the
// <schema>.basemap volume. This module loads the archives into memory and
// serves them to MapLibre's pmtiles protocol, which reads them with HTTP Range
// requests:
//
// GET /api/basemap/manifest          → {build, archives: {name: {bbox, maxzoom}}}, or 503 before the first build
// GET /api/basemap/:name.pmtiles     → the archive; honours Range
//
// - region / overview (streets and labels) are required. terrain-region /
//   terrain-overview (elevation, for the Terrain layer) come as a pair or not
//   at all; without them the manifest omits them and the client disables the
//   Terrain layer.
//
// - Read as the app service principal in every auth mode: the basemap is not
//   customer data (app resource `basemap`, READ_VOLUME).
// - Concurrent requests during a load share it. Every RELOAD_MS the manifest
//   is re-read; a new build is loaded in the background and swapped in whole,
//   and a failed load keeps the previous archives serving.
// - ETag = the archive's sha256 from the manifest, so the pmtiles client sees
//   one consistent archive per build.
import type { Application, Request, Response } from "express";
import { z } from "zod";
import { resolveCatalog, resolveHost, resolveSchema, resolveSpToken } from "./dbx";

export const ARCHIVE_NAMES = ["region", "overview", "terrain-region", "terrain-overview"] as const;
export type ArchiveName = (typeof ARCHIVE_NAMES)[number];
const STREETS_ARCHIVES = ["region", "overview"] as const;
const TERRAIN_ARCHIVES = ["terrain-region", "terrain-overview"] as const;
export const RELOAD_MS = 6 * 60 * 60 * 1000;
export const RETRY_MS = 5 * 60 * 1000;
// How long a request waits for the first load (~5 s for 200 MB) before a 503,
// well inside the Apps proxy's 120 s limit.
export const FIRST_LOAD_WAIT_MS = 30_000;
export const TERRAIN_RETRIES = 3;
const FILE_RE = /^[a-z]+(?:-[a-z]+)*-[0-9a-f]{16}\.pmtiles$/;

const archiveMeta = z.object({
  file: z.string().regex(FILE_RE),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  maxzoom: z.number().int().min(0).max(15),
  // Terrain only: the territory's elevation range in metres, for the colour ramp.
  elevation: z.tuple([z.number(), z.number()]).refine(([lo, hi]) => hi > lo, "elevation range must ascend").optional(),
});
export const manifestSchema = z.object({
  build: z.string(),
  built_at: z.string().optional(),
  // Terrain is optional, so a bad or unpaired terrain entry is dropped rather
  // than failing the manifest (and streets with it).
  archives: z.object({
    region: archiveMeta,
    overview: archiveMeta,
    "terrain-region": archiveMeta.optional().catch(undefined),
    "terrain-overview": archiveMeta.optional().catch(undefined),
  }).transform((a) => (a["terrain-region"] && a["terrain-overview"]
    ? a
    : { region: a.region, overview: a.overview, "terrain-region": undefined, "terrain-overview": undefined })),
});
export type Manifest = z.infer<typeof manifestSchema>;

// Where the bytes come from. The volume in production; a fake in tests.
export interface BasemapSource {
  // null when the volume has no manifest yet (refresh job never run).
  readManifest(): Promise<unknown | null>;
  readFile(file: string): Promise<Buffer>;
}

export interface LoadedBasemap {
  manifest: Manifest;
  archives: Partial<Record<ArchiveName, Buffer>>;
}

// The archives this manifest lists.
function listed(m: Manifest): ArchiveName[] {
  return ARCHIVE_NAMES.filter((n) => m.archives[n]);
}

export class BasemapStore {
  private current: LoadedBasemap | null = null;
  private loading: Promise<LoadedBasemap | null> | null = null;
  private lastAttempt = 0;
  private lastFailed = false;
  private lastError: string | null = null;
  // Terrain read failures for the current build; after TERRAIN_RETRIES the
  // store stops retrying until the build changes (or reloadMs passes).
  private terrainFailures = 0;
  private loadedFrom: Manifest | null = null;
  // Resolves when the first build's streets archives are serving, which can
  // be before its terrain has loaded.
  private firstServing: Promise<void>;
  private markServing!: () => void;

  constructor(
    private readonly source: BasemapSource,
    private readonly opts: { reloadMs?: number; retryMs?: number; firstLoadWaitMs?: number; now?: () => number } = {},
  ) {
    this.firstServing = new Promise((r) => { this.markServing = r; });
  }

  private now() { return (this.opts.now ?? Date.now)(); }

  // The archives to serve, loading or reloading as needed. Never throws: a
  // failed load returns whatever was serving before (null before the first).
  // Reloads every reloadMs; after a failed attempt (or before any build has
  // loaded), retries every retryMs.
  async get(): Promise<LoadedBasemap | null> {
    const interval = this.current && !this.lastFailed ? this.opts.reloadMs ?? RELOAD_MS : this.opts.retryMs ?? RETRY_MS;
    if (!this.loading && (this.lastAttempt === 0 || this.now() - this.lastAttempt >= interval)) {
      this.lastAttempt = this.now();
      this.loading = this.load().finally(() => { this.loading = null; });
    }
    // Before the first load, wait for it (bounded); afterwards keep serving
    // the current build while a reload runs in the background.
    if (!this.current && this.loading) {
      const waitMs = this.opts.firstLoadWaitMs ?? FIRST_LOAD_WAIT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((r) => { timer = setTimeout(() => r(null), waitMs); });
      try {
        return await Promise.race([this.loading, this.firstServing.then(() => this.current), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.current;
  }

  status() {
    return { loaded: Boolean(this.current), loading: Boolean(this.loading), build: this.current?.manifest.build ?? null, error: this.lastError };
  }

  private async load(): Promise<LoadedBasemap | null> {
    try {
      const raw = await this.source.readManifest();
      if (raw == null) {
        this.lastFailed = true;
        this.lastError = "no basemap manifest; run the basemap_refresh job";
        return this.current;
      }
      const manifest = manifestSchema.parse(raw);
      const unchanged = this.loadedFrom && sameBuild(this.loadedFrom, manifest);
      if (this.current && unchanged && (!this.lastFailed || this.terrainFailures >= TERRAIN_RETRIES)) {
        this.lastFailed = false;
        if (this.terrainFailures < TERRAIN_RETRIES) this.lastError = null;
        return this.current;
      }
      if (!unchanged) this.terrainFailures = 0;
      // An archive whose sha256 is unchanged is reused, not re-read.
      const prev = this.current;
      const read = async (name: ArchiveName) => {
        const meta = manifest.archives[name]!;
        if (prev && prev.manifest.archives[name]?.sha256 === meta.sha256 && prev.archives[name]) return [name, prev.archives[name]] as const;
        const buf = await this.source.readFile(meta.file);
        if (buf.length !== meta.bytes) throw new Error(`${meta.file}: ${buf.length} bytes, manifest says ${meta.bytes}`);
        return [name, buf] as const;
      };
      // Streets first; a failure there fails the load.
      const streets = Object.fromEntries(await Promise.all(STREETS_ARCHIVES.map(read)));
      const streetsOnly: Manifest = { ...manifest, archives: { region: manifest.archives.region, overview: manifest.archives.overview } };
      // Before the first build, serve streets while terrain loads.
      if (!this.current) {
        this.current = { manifest: streetsOnly, archives: streets };
        this.lastFailed = false;
        this.lastError = null;
        this.markServing();
      }
      // Terrain is optional: if it fails, serve streets only (the manifest then
      // omits terrain, so the client disables the layer) and retry after retryMs.
      let terrainError: string | null = null;
      let terrain: Partial<Record<ArchiveName, Buffer>> = {};
      if (manifest.archives["terrain-region"]) {
        try {
          terrain = Object.fromEntries(await Promise.all(TERRAIN_ARCHIVES.map(read)));
        } catch (e) {
          this.terrainFailures++;
          terrainError = `terrain: ${e instanceof Error ? e.message : String(e)}`;
          console.warn(`[basemap] ${terrainError}; serving streets only`);
        }
      }
      const served = terrainError ? streetsOnly : manifest;
      this.current = { manifest: served, archives: { ...streets, ...terrain } };
      this.loadedFrom = manifest;
      if (!terrainError) this.terrainFailures = 0;
      // Retry a failed terrain read after retryMs, a few times per build.
      this.lastFailed = terrainError !== null && this.terrainFailures < TERRAIN_RETRIES;
      this.lastError = terrainError;
      console.log(`[basemap] serving build ${served.build} (${listed(served).map((n) => `${n} ${(served.archives[n]!.bytes / 1e6).toFixed(1)} MB`).join(", ")})`);
      return this.current;
    } catch (e) {
      this.lastFailed = true;
      this.lastError = e instanceof Error ? e.message : String(e);
      console.warn(`[basemap] load failed: ${this.lastError}`);
      return this.current;
    }
  }
}

// Same archives and the same metadata (a rebuild can change only the
// terrain's elevation range).
function sameBuild(a: Manifest, b: Manifest): boolean {
  return ARCHIVE_NAMES.every((n) => JSON.stringify(a.archives[n]) === JSON.stringify(b.archives[n]));
}

// One `bytes=` range against a resource of `size` bytes. null = no usable
// Range header (serve the whole body); "unsatisfiable" = 416.
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // multi-range or malformed: whole body
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

export function manifestHandler(store: BasemapStore) {
  return async (_req: Request, res: Response) => {
    const b = await store.get();
    if (!b) {
      const st = store.status();
      res.setHeader("Cache-Control", "no-store");
      res.status(503).json({ error: "basemap unavailable", loading: st.loading, detail: st.error });
      return;
    }
    const { build, archives } = b.manifest;
    res.setHeader("Cache-Control", "private, no-cache");
    res.json({
      build,
      archives: Object.fromEntries(listed(b.manifest).map((n) => {
        const { bbox, maxzoom, elevation } = archives[n]!;
        return [n, { bbox, maxzoom, ...(elevation ? { elevation } : {}) }];
      })),
    });
  };
}

export function archiveHandler(store: BasemapStore) {
  return async (req: Request, res: Response) => {
    const name = req.params.name as ArchiveName;
    if (!ARCHIVE_NAMES.includes(name)) {
      res.status(404).end();
      return;
    }
    const b = await store.get();
    if (!b) {
      res.status(503).json({ error: "basemap unavailable" });
      return;
    }
    const buf = b.archives[name];
    const meta = b.manifest.archives[name];
    if (!buf || !meta) {
      res.status(404).end();
      return;
    }
    const etag = `"${meta.sha256}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", "application/octet-stream");
    // no-transform: the tiles inside are already compressed; keep any
    // compression middleware off the byte ranges.
    res.setHeader("Cache-Control", "private, max-age=86400, no-transform");
    const ifRange = req.headers["if-range"];
    const range = ifRange && ifRange !== etag ? null : parseRange(req.headers.range, buf.length);
    if (range === "unsatisfiable") {
      res.status(416).setHeader("Content-Range", `bytes */${buf.length}`).end();
      return;
    }
    if (!range) {
      if (req.headers["if-none-match"] === etag) {
        res.status(304).end();
        return;
      }
      res.status(200).setHeader("Content-Length", String(buf.length)).end(buf);
      return;
    }
    res.status(206)
      .setHeader("Content-Range", `bytes ${range.start}-${range.end}/${buf.length}`)
      .setHeader("Content-Length", String(range.end - range.start + 1))
      .end(buf.subarray(range.start, range.end + 1));
  };
}

// The basemap volume, read through the Files API as the app SP.
export function volumeSource(volumePath: string): BasemapSource {
  const get = async (file: string, timeoutMs: number) => {
    const host = resolveHost();
    const token = await resolveSpToken(host);
    if (!host || !token) throw new Error("service principal auth unavailable");
    return fetch(`${host}/api/2.0/fs/files${encodeURI(`${volumePath}/${file}`)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
  return {
    async readManifest() {
      const r = await get("manifest.json", 30_000);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`manifest ${r.status}: ${(await r.text()).slice(0, 300)}`);
      return r.json();
    },
    async readFile(file) {
      if (!FILE_RE.test(file)) throw new Error(`unexpected archive name ${file}`);
      const r = await get(file, 5 * 60_000);
      if (!r.ok) throw new Error(`${file} ${r.status}: ${(await r.text()).slice(0, 300)}`);
      return Buffer.from(await r.arrayBuffer());
    },
  };
}

// Never throws: a misconfigured basemap must not stop the routes registered
// after it. Without a catalog/schema the routes answer 503.
export function registerBasemap(server: { extend(fn: (app: Application) => void): void }, store?: BasemapStore) {
  if (!store) {
    let source: BasemapSource;
    try {
      source = volumeSource(`/Volumes/${resolveCatalog()}/${resolveSchema()}/basemap`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[basemap] disabled: ${msg}`);
      source = { readManifest: () => Promise.reject(new Error(msg)), readFile: () => Promise.reject(new Error(msg)) };
    }
    store = new BasemapStore(source);
  }
  const s = store;
  server.extend((app) => {
    app.get("/api/basemap/manifest", manifestHandler(s));
    app.get("/api/basemap/:name.pmtiles", archiveHandler(s));
  });
  // Start loading at boot so the first map view doesn't wait for ~200 MB.
  void s.get();
  return s;
}
