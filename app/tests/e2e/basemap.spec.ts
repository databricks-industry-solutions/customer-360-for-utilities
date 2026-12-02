// The self-hosted basemap (docs/basemap-design.md): the page reaches no origin
// but the app's, tiles arrive as Range responses, MapLibre's worker loads, and
// both basemap sources draw at their zoom bands, and the Terrain layer adds
// hillshade from the elevation archives. Screenshots go to
// test-results/basemap-*.png for a visual check.
import { expect, test } from "./fixtures";

type Rendered = { region: number; overview: number; labels: number };

test("basemap: self-hosted tiles draw at every zoom band with no third-party request", async ({ page }) => {
  const appOrigin = new URL(process.env.E2E_BASE_URL ?? "http://localhost:8000").origin;
  const foreign: string[] = [];
  const ranges: number[] = [];
  const terrainRanges: number[] = [];
  const errors: string[] = [];
  let workerStatus: number | null = null;
  page.on("request", (r) => {
    const u = r.url();
    if (/^(data|blob):/.test(u)) return;
    if (new URL(u).origin !== appOrigin) foreign.push(u);
  });
  page.on("response", (r) => {
    const p = new URL(r.url()).pathname;
    if (/^\/api\/basemap\/(region|overview)\.pmtiles$/.test(p)) ranges.push(r.status());
    if (/^\/api\/basemap\/terrain-(region|overview)\.pmtiles$/.test(p)) terrainRanges.push(r.status());
    if (/maplibre-gl-worker.*\.mjs$/.test(p)) workerStatus = r.status();
  });
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto("/?map_perf=1");
  await page.waitForFunction(() => (window as any).__c360MapPerf?.map, null, { timeout: 90_000 });

  const show = async (zoom: number): Promise<Rendered> => {
    await page.evaluate((z) => { const m = (window as any).__c360MapPerf.map; m.jumpTo({ center: m.getCenter(), zoom: z }); }, zoom);
    await page.waitForFunction(() => (window as any).__c360MapPerf.map.areTilesLoaded(), null, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `test-results/basemap-z${zoom}.png` });
    return page.evaluate(() => {
      const m = (window as any).__c360MapPerf.map;
      const fs = m.queryRenderedFeatures() as { layer: { id: string; type: string } }[];
      return {
        region: fs.filter((f) => f.layer.id.startsWith("region-")).length,
        overview: fs.filter((f) => f.layer.id.startsWith("overview-")).length,
        labels: fs.filter((f) => f.layer.type === "symbol" && /^(region|overview)-/.test(f.layer.id)).length,
      };
    });
  };

  const z5 = await show(5);
  const z10 = await show(10);
  const z14 = await show(14);

  // Terrain: the switcher swaps in the hillshade layers; both elevation
  // sources load. Streets again afterwards, so the preference is left as found.
  expect(terrainRanges).toEqual([]);
  await page.getByRole("radio", { name: "Terrain" }).click();
  await page.waitForFunction(() => (window as any).__c360MapPerf.map.getLayer("hillshade-terrain-region"), null, { timeout: 30_000 });
  await show(11);
  await page.screenshot({ path: "test-results/basemap-terrain-z11.png" });
  const terrainLoaded = await page.evaluate(() => {
    const m = (window as any).__c360MapPerf.map;
    return m.isSourceLoaded("terrain-region") && m.getLayer("hillshade-terrain-overview") != null;
  });
  await show(6);
  await page.getByRole("radio", { name: "Streets" }).click();
  await page.waitForFunction(() => !(window as any).__c360MapPerf.map.getLayer("hillshade-terrain-region"), null, { timeout: 30_000 });
  const dataLayersKept = await page.evaluate(() => (window as any).__c360MapPerf.map.getStyle().layers.some((l: { id: string }) => l.id === "cells-fill"));

  console.log(JSON.stringify({ z5, z10, z14, ranges: [...new Set(ranges)], terrainRanges: [...new Set(terrainRanges)], workerStatus, foreign, errors }, null, 2));

  expect(foreign).toEqual([]);
  expect(workerStatus).toBe(200);
  expect(ranges.length).toBeGreaterThan(0);
  expect(ranges.every((s) => s === 206 || s === 200 || s === 304)).toBe(true);
  expect(ranges).toContain(206);
  expect(z5.overview).toBeGreaterThan(0);
  expect(z10.region).toBeGreaterThan(0);
  expect(z14.region).toBeGreaterThan(0);
  expect(z10.labels + z14.labels).toBeGreaterThan(0);
  expect(terrainLoaded).toBe(true);
  expect(terrainRanges).toContain(206);
  expect(dataLayersKept).toBe(true);
  expect(errors).toEqual([]);
});
