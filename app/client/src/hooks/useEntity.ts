import { useCallback, useEffect, useState } from "react";
import { trackLoad } from "../demo/registry";

// Drawer data from the Lakebase entity routes:
// one request per drawer answers the header and every panel. Each panel is
// handed to its card as { data, loading, error }, the same shape useC360Query
// returns.
//
// Answers are cached for CACHE_MS per URL, so the compact rail card and the
// full drawer for the same premise share one request. Retry drops the cache.

// Why a read produced no record: Lakebase couldn't answer (503, network).
// Retryable, and not "not found".
export type EntityFailure = "unavailable";

export interface PanelResult<T> {
  data: T[] | null;
  loading: boolean;
  error: string | null;
}

type Outcome =
  | { kind: "ok"; body: Record<string, unknown>; ms: number; pgMs?: string }
  | { kind: "not_found" }
  | { kind: "failed"; failure: EntityFailure | null; error: string };

const CACHE_MS = 30_000;
const CACHE_MAX = 20;
const cache = new Map<string, { at: number; p: Promise<Outcome> }>();

// Drop expired answers, and the oldest past CACHE_MAX (Map keeps insertion
// order), so a long session doesn't keep every drawer it ever opened.
function prune(now: number): void {
  for (const [k, v] of cache) if (now - v.at >= CACHE_MS) cache.delete(k);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

async function load(url: string): Promise<Outcome> {
  const t0 = performance.now();
  let r: globalThis.Response;
  try {
    r = await fetch(url, { headers: { Accept: "application/json" } });
  } catch (e) {
    // A network failure (fetch rejected) is the same to the viewer as a 503.
    return { kind: "failed", failure: "unavailable", error: e instanceof Error ? e.message : String(e) };
  }
  const isJson = (r.headers.get("content-type") ?? "").includes("application/json");
  // A non-JSON reply is the proxy or a missing route, not an answer. A plain
  // 404 means this deploy has no Lakebase (no LAKEBASE_ENDPOINT, so the entity
  // routes aren't registered) — say so rather than "not found".
  if (!isJson) {
    if (r.status === 404) return { kind: "failed", failure: null, error: "Drawer data needs Lakebase, which this deployment doesn't have configured (LAKEBASE_ENDPOINT)." };
    return { kind: "failed", failure: r.status >= 500 ? "unavailable" : null, error: `entity route ${r.status}` };
  }
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (r.status === 404) return { kind: "not_found" };
  // 5xx: Lakebase couldn't answer, worth a retry. Any other 4xx (a bad key)
  // won't change on retry: show the server's message.
  if (r.status >= 500) return { kind: "failed", failure: "unavailable", error: `entity route ${r.status}` };
  if (!r.ok) return { kind: "failed", failure: null, error: typeof j.error === "string" ? j.error : `entity route ${r.status}` };
  const pgMs = /lakebase;dur=(\d+)/.exec(r.headers.get("server-timing") ?? "")?.[1];
  return { kind: "ok", body: j, ms: Math.round(performance.now() - t0), pgMs };
}

function cached(url: string, fresh: boolean): Promise<Outcome> {
  const now = performance.now();
  prune(now);
  const hit = cache.get(url);
  if (!fresh && hit) return hit.p;
  // The demo tour waits for drawer loads to settle before it moves on.
  const p = trackLoad(load(url));
  cache.delete(url);
  cache.set(url, { at: now, p });
  // Failures aren't worth keeping: the next mount asks again.
  void p.then((o) => { if (o.kind !== "ok" && cache.get(url)?.p === p) cache.delete(url); });
  return p;
}

export interface EntityResult {
  // null while loading; "not_found" for a JSON 404.
  body: Record<string, unknown> | "not_found" | null;
  loading: boolean;
  error: string | null;
  failure: EntityFailure | null;
  // "Lakebase · 84 ms (Postgres 6 ms)"
  source?: string;
  retry: () => void;
}

export function useEntity(url: string | null): EntityResult {
  // Retries count per url: a Retry on one key bypasses the cache for that key
  // only, not for every key this component loads afterwards.
  const [retries, setRetries] = useState<{ url: string | null; n: number }>({ url: null, n: 0 });
  const attempt = retries.url === url ? retries.n : 0;
  // Keyed by url + attempt so a key switch or a retry never shows the previous answer.
  const key = `${url}#${attempt}`;
  const [state, setState] = useState<{ key: string; outcome: Outcome } | null>(null);
  const retry = useCallback(() => setRetries((r) => ({ url, n: r.url === url ? r.n + 1 : 1 })), [url]);

  useEffect(() => {
    if (!url) return;
    let live = true;
    void cached(url, attempt > 0).then((outcome) => { if (live) setState({ key, outcome }); });
    return () => { live = false; };
  }, [url, attempt, key]);

  if (!url || !state || state.key !== key) return { body: null, loading: Boolean(url), error: null, failure: null, retry };
  const o = state.outcome;
  if (o.kind === "not_found") return { body: "not_found", loading: false, error: null, failure: null, retry };
  if (o.kind === "failed") return { body: null, loading: false, error: o.error, failure: o.failure, retry };
  return {
    body: o.body, loading: false, error: null, failure: null, retry,
    source: `Lakebase · ${o.ms} ms${o.pgMs ? ` (Postgres ${o.pgMs} ms)` : ""}`,
  };
}

// One panel of an entity answer, as its card expects it.
export function panelOf<T>(e: EntityResult, name: string): PanelResult<T> {
  if (e.loading) return { data: null, loading: true, error: null };
  if (e.body && e.body !== "not_found") {
    const v = e.body[name];
    return { data: Array.isArray(v) ? (v as T[]) : [], loading: false, error: null };
  }
  return { data: [], loading: false, error: e.error };
}
