// The browser territory's budgets, against a
// running app:
// - once the territory has loaded, no /api/genie/{cells,points,program-cells,
//   active-outage-*} requests while panning, zooming and filtering;
// - repaint p95 ≤ 50 ms, from the camera settling (or the debounced filter
//   change) to the first frame after the layer data lands, read from the
//   app's ?map_perf=1 probe. The camera moves by real mouse drags and wheel
//   zooms: a scripted jumpTo leaves the page idle, so React's render waits for
//   the next task (200–500 ms) in a way no user's gesture does. Headless
//   Chromium draws WebGL in software, hence --headed for the budgets;
// - a revisit of /api/map/territory with the build's ETag is a 304;
// - main-thread JS heap ≤ 200 MB (the worker's heap isn't visible here).
// The timing and heap budgets apply with E2E_MAP_PERF=1 and --headed (they're
// measured, not asserted, otherwise); E2E_MAP_PERF_OUT=<file> writes the
// measurements as JSON.
//
// Routed requests (the bearer fixture) bypass the browser HTTP cache, so the
// 304 is checked with an explicit If-None-Match.
import { writeFileSync } from "node:fs";
import { expect, test } from "./fixtures";
import { MAP_ROUTE, gestureSteps, p95, runGestures } from "./mapGestures";

const REPAINT_P95_MS = 50;
const HEAP_MB = 200;

test("map: after the territory loads, pans, zooms and filters repaint locally within budget", async ({ page }) => {
  let readyAt = Infinity;
  const late: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (MAP_ROUTE.test(u.pathname) && Date.now() > readyAt) late.push(u.pathname);
  });
  const territory = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/map/territory", { timeout: 120_000 });
  const ready = page.waitForEvent("console", { predicate: (m) => /\[territory\] .* premises, prepared/.test(m.text()), timeout: 120_000 });
  const started = Date.now();
  await page.goto("/?map_perf=1");
  const tr = await territory;
  expect(tr.status()).toBe(200);
  const etag = tr.headers().etag;
  const loadedMsg = (await ready).text();
  const loadMs = Date.now() - started;
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 60_000 });
  // Let requests dispatched before the switch-over finish or abort.
  await page.waitForTimeout(2000);
  readyAt = Date.now();

  const { samples } = await runGestures(page, gestureSteps(3));

  const heapMb = await page.evaluate(() => ((performance as any).memory?.usedJSHeapSize ?? 0) / 1e6);
  const revisit = await page.evaluate(async (tag) => {
    const r = await fetch("/api/map/territory", { cache: "no-store", headers: { "If-None-Match": tag } });
    return r.status;
  }, etag);

  const result = {
    territory: loadedMsg, page_to_territory_ready_ms: loadMs, etag,
    repaints: samples.length, repaint_p95_ms: Math.round(p95(samples.map((x) => x.ms)) * 10) / 10,
    repaint_max_ms: Math.round(Math.max(...samples.map((x) => x.ms)) * 10) / 10,
    by_kind: Object.fromEntries(["camera", "filter"].map((k) => [k, samples.filter((x) => x.kind === k).map((x) => Math.round(x.ms))])),
    max_dots_drawn: Math.max(...samples.map((x) => x.dots)),
    map_requests_after_load: late, revisit_status: revisit, main_heap_mb: Math.round(heapMb),
  };
  console.log(JSON.stringify(result, null, 2));
  if (process.env.E2E_MAP_PERF_OUT) writeFileSync(process.env.E2E_MAP_PERF_OUT, JSON.stringify(result, null, 2) + "\n");

  expect(samples.length).toBeGreaterThanOrEqual(10);
  expect(late).toEqual([]);
  expect(revisit).toBe(304);
  if (process.env.E2E_MAP_PERF === "1") {
    expect(result.repaint_p95_ms).toBeLessThanOrEqual(REPAINT_P95_MS);
    expect(heapMb).toBeLessThanOrEqual(HEAP_MB);
  }
});

test("map: a territory dot click opens its premise, and the drill resolves its rows", async ({ page }) => {
  const ready = page.waitForEvent("console", { predicate: (m) => /\[territory\] .* premises, prepared/.test(m.text()), timeout: 120_000 });
  await page.goto("/?map_perf=1");
  await ready;
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 60_000 });
  // Zoom into the dots tier and centre on one territory dot.
  await page.evaluate(() => { const p = (window as any).__c360MapPerf; p.map.jumpTo({ center: p.map.getCenter(), zoom: 14 }); });
  await page.waitForFunction(() => { const d = (window as any).__c360MapPerf.dots(); return d.n > 0 && d.rows; }, null, { timeout: 30_000 });
  const target = await page.evaluate(() => {
    const p = (window as any).__c360MapPerf, d = p.dots();
    const k = Math.floor(d.n / 2);
    return { row: d.rows[k] as number, lon: d.positions[2 * k] as number, lat: d.positions[2 * k + 1] as number };
  });
  await page.evaluate(({ lon, lat }) => (window as any).__c360MapPerf.map.jumpTo({ center: [lon, lat], zoom: 16 }), target);
  await page.waitForTimeout(2500);
  const px = await page.evaluate(({ lon, lat }) => { const q = (window as any).__c360MapPerf.map.project([lon, lat]); return { x: q.x, y: q.y }; }, target);
  const box = (await page.locator("canvas.maplibregl-canvas").first().boundingBox())!;
  const rowsReq = page.waitForRequest((r) => new URL(r.url()).pathname === "/api/map/rows" && r.method() === "POST");
  const find = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/map/find" && r.ok(), { timeout: 30_000 });
  await page.mouse.click(box.x + px.x, box.y + px.y);
  const sent = JSON.parse((await rowsReq).postData() ?? "{}");
  expect(sent.rows).toEqual([target.row]);
  await expect(page.locator(".cell-drill").first()).toBeVisible({ timeout: 30_000 });
  // The drill's rows (the premise, or every premise of the customer) include the clicked one.
  const found = await (await find).json();
  expect(found.rows).toContain(target.row);
});

// A box over territory dots dims the map from the
// worker's mask before /api/focus/set has answered (held back 3 s here), with
// no warehouse map request; /focus/set gets the drawn rows as a bitset; and
// the rail's counts (/focus/summary) equal the mask's.
test("map: a box over territory dots updates the map at once, and the rail counts equal the mask's", async ({ page }) => {
  const ready = page.waitForEvent("console", { predicate: (m) => /\[territory\] .* premises, prepared/.test(m.text()), timeout: 120_000 });
  await page.goto("/?map_perf=1");
  await ready;
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 60_000 });
  await page.evaluate(() => { const p = (window as any).__c360MapPerf; p.map.jumpTo({ center: p.map.getCenter(), zoom: 14 }); });
  await page.waitForFunction(() => { const d = (window as any).__c360MapPerf.dots(); return d.n > 50 && d.rows; }, null, { timeout: 30_000 });
  // Centre on a territory dot, so the box holds premises.
  await page.evaluate(() => {
    const p = (window as any).__c360MapPerf, d = p.dots(), k = Math.floor(d.n / 2);
    p.map.jumpTo({ center: [d.positions[2 * k], d.positions[2 * k + 1]], zoom: 15 });
  });
  await page.waitForTimeout(2500);

  const late: string[] = [];
  page.on("request", (r) => { const u = new URL(r.url()); if (MAP_ROUTE.test(u.pathname)) late.push(u.pathname); });
  let setBody: Record<string, unknown> | null = null;
  let setAnsweredAt = Infinity;
  await page.route("**/api/focus/set", async (route) => {
    setBody = JSON.parse(route.request().postData() ?? "{}");
    await new Promise((r) => setTimeout(r, 3000));
    // Page routes run before the fixture's context route, so add its bearer here.
    const bearer = process.env.E2E_BEARER_TOKEN;
    const res = await route.fetch(bearer ? { headers: { ...route.request().headers(), authorization: `Bearer ${bearer}` } } : undefined);
    setAnsweredAt = Date.now();
    await route.fulfill({ response: res });
  });
  const summary = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/focus/summary" && r.ok(), { timeout: 60_000 });

  await page.getByRole("button", { name: /Build focus group/ }).click();
  await page.getByRole("button", { name: /Box/ }).click();
  const box = (await page.locator("canvas.maplibregl-canvas").first().boundingBox())!;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  // Up and left of the centre: the "Ask the map" panel sits bottom right,
  // and a mouse-up over it never reaches the map. Not so far up that the
  // press lands on the layer panel (top left), which grows a "Drawing" row
  // in box mode.
  await page.mouse.move(cx - 200, cy - 150);
  // Time in the page: from the mouse-up to the first frame with the cohort.
  await page.evaluate(() => window.addEventListener("mouseup", () => { (window as any).__boxUpAt = performance.now(); }, { capture: true, once: true }));
  await page.mouse.down();
  await page.mouse.move(cx + 60, cy - 20, { steps: 10 });
  await page.mouse.up();

  // The dots carry the cohort (dimmed outside it) well before /set answers.
  const shownMs = await page.waitForFunction(() => {
    const d = (window as any).__c360MapPerf.dots();
    if (!d.cohort) return false;
    for (let k = 0; k < d.n; k++) if (d.flags[k] & 16) return performance.now() - (window as any).__boxUpAt;
    return false;
  }, null, { timeout: 2500, polling: "raf" }).then((h) => h.jsonValue() as Promise<number>).catch(async (e) => {
    const st = await page.evaluate(() => { const p = (window as any).__c360MapPerf, d = p.dots(); return { cohort: p.cohort(), dotsCohort: d.cohort, n: d.n, hasRows: !!d.rows }; });
    console.log("DEBUG", JSON.stringify({ st, setBody: setBody ? Object.keys(setBody) : null, late }));
    throw e;
  });
  const shownAt = Date.now();
  expect(shownAt).toBeLessThan(setAnsweredAt);

  const info = await page.evaluate(() => (window as any).__c360MapPerf.cohort());
  expect(info?.locations).toBeGreaterThan(0);
  expect(typeof setBody!.rows).toBe("string");
  expect(setBody!.source_version).toBe(info.version);
  const s = await (await summary).json();
  expect({ locations: s.cohortLocations, customers: s.cohortCustomers }).toEqual({ locations: info.locations, customers: info.customers });
  expect(late).toEqual([]);
  // "Instant": within the repaint budget (asserted headed, as the budgets above).
  if (process.env.E2E_MAP_PERF === "1") expect(shownMs).toBeLessThanOrEqual(REPAINT_P95_MS);
  console.log(JSON.stringify({ box_to_map_ms: Math.round(shownMs), set_held_ms: 3000, cohort: info, summary: { locations: s.cohortLocations, customers: s.cohortCustomers } }));
});

// A drawn area the focus set refuses (413 here) is answered before any write:
// with no group before it the map goes back to the territory; with one, that
// group is shown again (the server still holds it). Either way the map says why.
test("map: a refused focus group keeps the one before it and says why", async ({ page }) => {
  const ready = page.waitForEvent("console", { predicate: (m) => /\[territory\] .* premises, prepared/.test(m.text()), timeout: 120_000 });
  await page.goto("/?map_perf=1");
  await ready;
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 60_000 });
  await page.evaluate(() => { const p = (window as any).__c360MapPerf; p.map.jumpTo({ center: p.map.getCenter(), zoom: 14 }); });
  await page.waitForFunction(() => { const d = (window as any).__c360MapPerf.dots(); return d.n > 50 && d.rows; }, null, { timeout: 30_000 });
  await page.evaluate(() => {
    const p = (window as any).__c360MapPerf, d = p.dots(), k = Math.floor(d.n / 2);
    p.map.jumpTo({ center: [d.positions[2 * k], d.positions[2 * k + 1]], zoom: 15 });
  });
  await page.waitForTimeout(2500);
  const box = (await page.locator("canvas.maplibregl-canvas").first().boundingBox())!;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const draw = async (x0: number, y0: number, x1: number, y1: number) => {
    await page.getByRole("button", { name: /(Build focus group|Edit focus)/ }).click();
    await page.getByRole("button", { name: /Box/ }).click();
    await page.mouse.move(cx + x0, cy + y0);
    await page.mouse.down();
    await page.mouse.move(cx + x1, cy + y1, { steps: 10 });
    await page.mouse.up();
  };
  const inFocus = () => page.evaluate(() => {
    const d = (window as any).__c360MapPerf.dots();
    let n = 0;
    if (d.cohort) for (let k = 0; k < d.n; k++) if (d.flags[k] & 16) n++;
    return n;
  });

  // No group yet: refused → back to the territory. Only the next save is
  // refused (the restore of a previous group is a save too).
  let refuse = true;
  await page.route("**/api/focus/set", (route) => (refuse && !(refuse = false)
    ? route.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "too detailed", reason: "too_detailed" }) })
    : route.fallback()));
  await draw(-200, -150, 60, -20);
  await expect(page.getByText(/too detailed to save as a focus group/)).toBeVisible();
  await page.waitForFunction(() => !(window as any).__c360MapPerf.dots().cohort, null, { timeout: 10_000 });

  // A group that saves, then a refused one over it: the first is shown again.
  const saved = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/focus/summary" && r.ok(), { timeout: 60_000 });
  await draw(-200, -150, 60, -20);
  await saved;
  await page.waitForFunction(() => (window as any).__c360MapPerf.dots().cohort, null, { timeout: 10_000 });
  const first = await inFocus();
  expect(first).toBeGreaterThan(0);
  refuse = true;
  await draw(-60, -180, 140, -40); // clear of the layer panel (top left)
  await expect(page.getByText(/too detailed to save as a focus group/)).toBeVisible();
  await page.waitForFunction((n) => {
    const d = (window as any).__c360MapPerf.dots();
    let k2 = 0;
    if (d.cohort) for (let k = 0; k < d.n; k++) if (d.flags[k] & 16) k2++;
    return k2 === n;
  }, first, { timeout: 15_000 });
});
