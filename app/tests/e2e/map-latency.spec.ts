// The map's latency before and after the browser territory, in the browser: the same real gestures (mapGestures.ts) on
// the same app, once on the territory and once with ?map_territory=off, which
// keeps the page on the warehouse routes (/api/genie/cells, /points,
// /program-cells, /active-outage-*).
//
// Per step: from the camera settling (or the debounced filter change) to the
// last frame after a layer-data commit, i.e. until the map shows the new
// view's data. A step waits until no map request is in flight and nothing has
// painted for 1 s. Also the first paint with data after the page opens, and
// for the territory, when it was ready.
//
// Opt in with E2E_MAP_LATENCY=1 (slow: the warehouse mode waits on every
// request); --headed, since headless Chromium draws WebGL in software.
// E2E_MAP_LATENCY_OUT=<file> writes the report. `scripts/perf/map_latency.py
// --browser` runs this and keeps the result with its route timings.
//
// Routed requests (the bearer fixture) pass through the Node test process,
// which adds a few ms to each warehouse-mode request; the territory makes
// none after it loads.
import { writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { MAP_ROUTE, gestureSteps, p50, p95, runGestures, type Sample } from "./mapGestures";

const ROUNDS = Number(process.env.E2E_MAP_LATENCY_ROUNDS) || 3;
const results: Record<string, unknown> = {};

test.describe.configure({ mode: "serial" });
test.skip(process.env.E2E_MAP_LATENCY !== "1", "opt in with E2E_MAP_LATENCY=1");

// Written after each mode, before its assertions, so a failure keeps what
// was measured.
function save() {
  const out = process.env.E2E_MAP_LATENCY_OUT;
  if (out) writeFileSync(out, JSON.stringify({ base_url: process.env.E2E_BASE_URL, measured: new Date().toISOString(), rounds: ROUNDS, ...results }, null, 2) + "\n");
}

const stats = (xs: number[]) =>
  xs.length ? { n: xs.length, p50: Math.round(p50(xs)), p95: Math.round(p95(xs)), max: Math.round(Math.max(...xs)) } : { n: 0 };

// Counts map requests in flight; `quiet` waits for none in flight and no paint
// for 1 s (at least 1.5 s after the gesture, for the client's debounce), and
// fails the test if the map hasn't settled within 60 s.
function tracker(page: Page) {
  let inFlight = 0, total = 0;
  const live = new Set<object>();
  page.on("request", (r) => {
    if (!MAP_ROUTE.test(new URL(r.url()).pathname)) return;
    live.add(r); inFlight++; total++;
  });
  const done = (r: object) => { if (live.delete(r)) inFlight--; };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return {
    total: () => total,
    quiet: async (p: Page) => {
      const start = Date.now();
      await p.waitForTimeout(1500);
      while (Date.now() - start < 60_000) {
        const sinceRender = await p.evaluate(() => {
          const r = (window as any).__c360MapPerf.renders;
          return r.length ? performance.now() - r[r.length - 1].t : Infinity;
        });
        if (inFlight === 0 && sinceRender >= 1000) return;
        await p.waitForTimeout(250);
      }
      throw new Error(`map not settled after 60 s (${inFlight} map requests in flight)`);
    },
  };
}

function summarize(samples: Sample[]) {
  const cam = samples.filter((s) => s.kind === "camera").map((s) => s.ms);
  const fil = samples.filter((s) => s.kind === "filter").map((s) => s.ms);
  return {
    camera_ms: stats(cam), filter_ms: stats(fil), all_ms: stats(samples.map((s) => s.ms)),
    by_kind: { camera: cam.map(Math.round), filter: fil.map(Math.round) },
    max_dots_drawn: Math.max(0, ...samples.map((s) => s.dots)),
  };
}

// Page-relative time (performance.now() starts at navigation) of the first
// frame drawn with layer data.
const firstPaint = (page: Page) =>
  page.evaluate(() => {
    const r = (window as any).__c360MapPerf.renders.find((x: { cells: number; dots: number }) => x.cells > 0 || x.dots > 0);
    return r ? Math.round(r.t) : null;
  });

test("map latency: on the browser territory", async ({ page }) => {
  test.setTimeout(10 * 60_000);
  const t = tracker(page);
  const ready = page.waitForEvent("console", { predicate: (m) => /\[territory\] .* premises, prepared/.test(m.text()), timeout: 120_000 });
  await page.goto("/?map_perf=1");
  const msg = (await ready).text();
  const readyMs = await page.evaluate(() => Math.round(performance.now()));
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 60_000 });
  await page.waitForTimeout(2000); // requests dispatched before the switch-over finish
  const before = t.total();
  const { samples, unchanged } = await runGestures(page, gestureSteps(ROUNDS), t.quiet);
  results.territory = {
    territory: msg, first_paint_ms: await firstPaint(page), territory_ready_ms: readyMs,
    ...summarize(samples), unchanged_steps: unchanged, map_requests_during_gestures: t.total() - before,
  };
  console.log(JSON.stringify(results.territory, null, 2));
  save();
  expect(t.total() - before).toBe(0);
  expect(samples.length).toBeGreaterThanOrEqual(3 * ROUNDS);
});

test("map latency: on the warehouse routes (?map_territory=off)", async ({ page }) => {
  test.setTimeout(20 * 60_000);
  const t = tracker(page);
  await page.goto("/?map_perf=1&map_territory=off");
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 60_000 });
  await page.waitForFunction(() => (window as any).__c360MapPerf.renders.some((r: { cells: number }) => r.cells > 0), null, { timeout: 120_000 });
  await t.quiet(page);
  const before = t.total();
  const { samples, unchanged } = await runGestures(page, gestureSteps(ROUNDS), t.quiet);
  results.warehouse = {
    first_paint_ms: await firstPaint(page),
    ...summarize(samples), unchanged_steps: unchanged, map_requests_during_gestures: t.total() - before,
  };
  console.log(JSON.stringify(results.warehouse, null, 2));
  save();
  expect(t.total() - before).toBeGreaterThan(0);
  expect(samples.length).toBeGreaterThanOrEqual(3 * ROUNDS);
});

