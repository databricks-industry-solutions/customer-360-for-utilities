// The browser territory: downloads
// GET /api/map/territory once per data build, hands it to the territory
// worker, and answers the map's layer queries from it. One per page (a module
// singleton), so a remount or a second hook never downloads it twice.
//
// Status:
// - loading: downloading or preparing (the map stays on the warehouse routes,
//   with a quiet progress note);
// - ready: queries go to the worker;
// - server: the endpoint answered mode "server" (a territory above
//   map_territory_max_rows), so the map stays on the warehouse routes;
// - unavailable: the endpoint or the worker failed; retried after RETRY_MS,
//   doubling to MAX_RETRY_MS while it keeps failing, on the warehouse routes
//   meanwhile.
//
// A new build is picked up by a revalidating GET every REFRESH_MS and when the
// tab becomes visible (a 304, or the same X-Territory-Version, costs nothing).
// A 409 from /api/map/rows or /find means Lakebase already holds a newer build
// than the one served (the server builds it in the background): the territory
// is re-checked every RETRY_MS until the new one arrives.
//
// `?map_territory=off` keeps this page on the warehouse routes (debugging, and
// before/after comparisons).
import { useSyncExternalStore } from "react";
import type { ProgramRef } from "./aggregate";
import type { CohortCounts, CohortSpec } from "./cohort";
import type { QueryKind, Reply, Request, WireQuery } from "./territoryService";

export type TerritoryStatus =
  | { kind: "loading"; loadedBytes: number; totalBytes: number | null }
  // load: bumped per load into a worker (a crashed worker's replacement can
  // hold the same version, but none of its cohorts).
  | { kind: "ready"; version: string; rows: number; load: number }
  | { kind: "server" }
  | { kind: "unavailable"; error: string }
  | { kind: "off" };

export type QueryOutcome<T> = { superseded: true } | { superseded: false; result: T; version: string; ms: number };

export interface RowKeys { premise_number: (string | null)[]; account_number: (string | null)[]; customer_id: (string | null)[] }
export type FindKey = "premise_number" | "account_number" | "customer_id";

// The worker's cohort: queries pass `id` to apply its mask.
export interface CohortInfo extends CohortCounts { id: number; version: string }

export class VersionChangedError extends Error {}

const REFRESH_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 15 * 60_000;
const CHANGE_POLL_MS = 10_000;
const CHANGE_POLL_FOR_MS = 30 * 60_000;
const PROGRESS_EVERY_MS = 250;
const ROWS_PER_CALL = 100_000;

type Pending = { resolve: (o: QueryOutcome<unknown>) => void; reject: (e: Error) => void };

class TerritoryManager {
  status: TerritoryStatus = { kind: "loading", loadedBytes: 0, totalBytes: null };
  private listeners = new Set<() => void>();
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private loading: Promise<void> | null = null;
  private started = false;
  private loadedResolve: ((r: Extract<Reply, { type: "loaded" }>) => void) | null = null;
  private loadedReject: ((e: Error) => void) | null = null;
  // At most one pending retry, and one wait for a newer build.
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryMs = RETRY_MS;
  private changePoll: ReturnType<typeof setInterval> | null = null;
  private loads = 0;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    this.start();
    return () => { this.listeners.delete(fn); };
  };
  getStatus = () => this.status;

  private set(s: TerritoryStatus) {
    this.status = s;
    for (const fn of this.listeners) fn();
  }

  private start() {
    if (this.started || typeof window === "undefined") return;
    this.started = true;
    if (new URLSearchParams(window.location.search).get("map_territory") === "off") { this.set({ kind: "off" }); return; }
    this.refresh();
    setInterval(() => this.refresh(), REFRESH_MS);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") this.refresh(); });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("./territoryWorker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<Reply>) => this.onReply(e.data);
    w.onerror = (e) => {
      console.error("[territory] worker error", e.message);
      this.worker?.terminate();
      this.worker = null;
      for (const p of this.pending.values()) p.reject(new Error("territory worker failed"));
      this.pending.clear();
      this.loadedReject?.(new Error("territory worker failed"));
      // The worker held the territory: the map goes back to the warehouse
      // routes, and the retry downloads it into a new worker.
      this.unavailable("territory worker failed", true);
    };
    this.worker = w;
    return w;
  }

  private onReply(r: Reply) {
    if (r.type === "loaded") { this.loadedResolve?.(r); return; }
    if (r.type === "error" && r.id === undefined) { this.loadedReject?.(new Error(r.error)); return; }
    const id = r.id as number;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (r.type === "result") p.resolve({ superseded: false, result: r.result, version: r.version, ms: r.ms });
    else if (r.type === "cohort") p.resolve({ superseded: false, result: { id: r.id, version: r.version, locations: r.locations, customers: r.customers }, version: r.version, ms: r.ms });
    else if (r.type === "superseded") p.resolve({ superseded: true });
    else p.reject(new Error(r.error));
  }

  private unavailable(error: string, lost = false) {
    // Keep a ready territory serving through a failed refresh (unless the
    // worker holding it is gone).
    if (this.status.kind === "ready" && !lost) return;
    this.set({ kind: "unavailable", error });
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.refresh(); }, this.retryMs);
    this.retryMs = Math.min(MAX_RETRY_MS, 2 * this.retryMs);
  }

  // Lakebase holds a newer build than ours: re-check until it's served.
  awaitNewerBuild() {
    if (this.changePoll || this.status.kind !== "ready") return;
    const from = this.status.version, until = Date.now() + CHANGE_POLL_FOR_MS;
    const stop = () => { if (this.changePoll) clearInterval(this.changePoll); this.changePoll = null; };
    this.changePoll = setInterval(() => {
      if (this.status.kind !== "ready" || this.status.version !== from || Date.now() > until) { stop(); return; }
      this.refresh();
    }, CHANGE_POLL_MS);
    this.refresh();
  }

  // Revalidate; download and load a build the worker doesn't hold yet.
  refresh(): Promise<void> {
    if (this.status.kind === "off") return Promise.resolve();
    this.loading ??= this.load().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async load() {
    const current = this.status.kind === "ready" && this.worker ? this.status.version : null;
    try {
      const r = await fetch("/api/map/territory", { credentials: "same-origin" });
      if (r.status === 503) { await r.body?.cancel(); this.unavailable("territory not built yet"); return; }
      if (!r.ok) { await r.body?.cancel(); this.unavailable(`territory: HTTP ${r.status}`); return; }
      if ((r.headers.get("Content-Type") ?? "").includes("application/json")) {
        const j = await r.json();
        if (j.mode === "server") { if (this.status.kind !== "server") this.set({ kind: "server" }); return; }
        this.unavailable("territory: unexpected answer");
        return;
      }
      const version = r.headers.get("X-Territory-Version");
      if (current && version === current) { await r.body?.cancel(); return; }
      const total = Number(r.headers.get("X-Territory-Raw-Bytes")) || null;
      const buffer = await this.read(r, total, current === null);
      const w = this.ensureWorker();
      const loaded = new Promise<Extract<Reply, { type: "loaded" }>>((res, rej) => { this.loadedResolve = res; this.loadedReject = rej; });
      w.postMessage({ type: "load", buffer } satisfies Request, [buffer]);
      const l = await loaded;
      console.info(`[territory] ${l.version}: ${l.rows} premises, prepared in ${Math.round(l.ms)} ms`);
      this.retryMs = RETRY_MS;
      this.set({ kind: "ready", version: l.version, rows: l.rows, load: ++this.loads });
    } catch (e) {
      console.error("[territory] load failed", e);
      this.unavailable(e instanceof Error ? e.message : String(e));
    } finally {
      this.loadedResolve = this.loadedReject = null;
    }
  }

  // The body, with progress while nothing is loaded yet.
  private async read(r: Response, total: number | null, report: boolean): Promise<ArrayBuffer> {
    if (!r.body) return r.arrayBuffer();
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let got = 0, lastReport = 0;
    const now = () => performance.now();
    if (report) this.set({ kind: "loading", loadedBytes: 0, totalBytes: total });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      // A few updates a second: each one re-renders the map component.
      if (report && now() - lastReport > PROGRESS_EVERY_MS) { lastReport = now(); this.set({ kind: "loading", loadedBytes: got, totalBytes: total }); }
    }
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out.buffer;
  }

  query<T>(channel: string, kind: QueryKind, query: WireQuery, extra: { program?: ProgramRef; rows?: number[] } = {}): Promise<QueryOutcome<T>> {
    const w = this.worker;
    if (!w || this.status.kind !== "ready") return Promise.reject(new Error("territory not loaded"));
    const id = this.nextId++;
    return new Promise<QueryOutcome<T>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as Pending["resolve"], reject });
      w.postMessage({ type: "query", channel, id, kind, query, ...extra } satisfies Request);
    });
  }

  // Compute (or, with null, clear) the worker's cohort. Its mask indexes the
  // loaded build's rows, so the spec must too (rows/bits of another build are
  // the caller's to refuse: CohortInfo.version names the build used).
  async cohort(spec: CohortSpec | null): Promise<CohortInfo> {
    const w = this.worker;
    if (!w || this.status.kind !== "ready") throw new Error("territory not loaded");
    const id = this.nextId++;
    const o = await new Promise<QueryOutcome<CohortInfo>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as Pending["resolve"], reject });
      w.postMessage({ type: "cohort", id, spec } satisfies Request);
    });
    if (o.superseded) throw new Error("cohort superseded");
    return o.result;
  }

  private async post(path: string, body: unknown): Promise<any> {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 409) { this.awaitNewerBuild(); throw new VersionChangedError("the territory changed; reloading"); }
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r.json();
  }

  // Territory rows → string keys (POST /api/map/rows), in order.
  async keys(version: string, rows: ArrayLike<number>): Promise<RowKeys> {
    const out: RowKeys = { premise_number: [], account_number: [], customer_id: [] };
    for (let i = 0; i < rows.length; i += ROWS_PER_CALL) {
      const chunk = Array.from({ length: Math.min(ROWS_PER_CALL, rows.length - i) }, (_, k) => rows[i + k]);
      const j = await this.post("/api/map/rows", { source_version: version, rows: chunk });
      out.premise_number.push(...j.premise_number);
      out.account_number.push(...j.account_number);
      out.customer_id.push(...j.customer_id);
    }
    return out;
  }

  // One key → the territory rows holding it (POST /api/map/find).
  async find(version: string, key: FindKey, value: string): Promise<number[]> {
    const j = await this.post("/api/map/find", { source_version: version, [key]: value });
    if (j.truncated) console.warn(`[territory] ${key} ${value} holds more premises than /find returns; showing ${j.rows.length}`);
    return j.rows as number[];
  }
}

const manager = new TerritoryManager();

export interface TerritoryClient {
  version: string;
  // The build's row count, and which load into a worker this client is for.
  rows: number;
  load: number;
  query: TerritoryManager["query"];
  // Keys of rows of `version` (default: this client's). Pass the version the
  // rows came from (a DotSet's), so rows of an older build 409 instead of
  // resolving to another build's premises.
  keys: (rows: ArrayLike<number>, version?: string) => Promise<RowKeys>;
  find: (key: FindKey, value: string) => Promise<number[]>;
  // Set the worker's cohort (null clears it). Rejects when the worker holds
  // another build than this client's: the spec's rows would index the wrong one.
  setCohort: (spec: CohortSpec | null) => Promise<CohortInfo>;
  // Another route answered 409 for this build (/focus/set): reload it.
  versionChanged: () => void;
}

// One client per load, so it can sit in effect deps: a new build (or a new
// worker) is a new client, and every query re-runs against it.
let client: TerritoryClient | null = null;
function clientFor(s: TerritoryStatus): TerritoryClient | null {
  if (s.kind !== "ready") return null;
  if (client?.load !== s.load) {
    const version = s.version;
    client = {
      version, rows: s.rows, load: s.load,
      query: (...a) => manager.query(...a),
      keys: (rows, v) => manager.keys(v ?? version, rows),
      find: (key, value) => manager.find(version, key, value),
      versionChanged: () => manager.awaitNewerBuild(),
      setCohort: async (spec) => {
        const info = await manager.cohort(spec);
        if (spec !== null && info.version !== version) throw new VersionChangedError(`the territory is now ${info.version}, not ${version}`);
        return info;
      },
    };
  }
  return client;
}

export function useTerritory(): { status: TerritoryStatus; client: TerritoryClient | null } {
  const status = useSyncExternalStore(manager.subscribe, manager.getStatus, manager.getStatus);
  return { status, client: clientFor(status) };
}
