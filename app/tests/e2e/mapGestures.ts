// Real map gestures, timed by the app's ?map_perf=1 probe (ExplorerMap.tsx):
// shared by territory.spec.ts (the repaint budget) and map-latency.spec.ts
// (territory vs the warehouse routes, same gestures).
//
// The camera moves by real mouse drags and wheel zooms: a scripted jumpTo
// leaves the page idle, so React's render waits for the next task (200–500 ms)
// in a way no user's gesture does.
import type { Page } from "@playwright/test";

// The warehouse map routes (the pre-territory map).
export const MAP_ROUTE = /^\/api\/genie\/(cells|points|program-cells|active-outage-)/;

export type Step = { kind: "drag"; dx: number; dy: number } | { kind: "wheel"; dy: number } | { kind: "filter"; flag: string };
export type Sample = { kind: "camera" | "filter"; ms: number; cells: number; dots: number };

export const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};
export const p50 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.5 * s.length) - 1)];
};

// Pans, zoom-ins to street level (dots), a zoom back out, and a filter toggled
// on and off, per round.
export function gestureSteps(rounds = 3): Step[] {
  const steps: Step[] = [];
  for (let round = 0; round < rounds; round++) {
    steps.push(
      { kind: "drag", dx: 500, dy: 0 }, { kind: "drag", dx: -500, dy: 300 }, { kind: "wheel", dy: -600 }, { kind: "drag", dx: 400, dy: -200 },
      { kind: "wheel", dy: -600 }, { kind: "drag", dx: -300, dy: 200 }, { kind: "wheel", dy: 1200 }, { kind: "drag", dx: 0, dy: -300 },
      { kind: "filter", flag: "payment_stress" }, { kind: "filter", flag: "payment_stress" },
    );
  }
  return steps;
}

// Runs each step, waits for `settle(page)` (default: 2 s), then reads the last
// cause after the gesture began (a drag's inertia or a wheel's easing can
// settle more than once) to the last frame after a layer-data commit. A move
// inside the padded viewport already loaded changes no data, so it gives no
// sample (counted in `unchanged`).
export async function runGestures(page: Page, steps: Step[], settle?: (page: Page) => Promise<void>): Promise<{ samples: Sample[]; unchanged: number }> {
  const box = (await page.locator("canvas.maplibregl-canvas").first().boundingBox())!;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const samples: Sample[] = [];
  let unchanged = 0;
  for (const s of steps) {
    const before = await page.evaluate(() => performance.now());
    if (s.kind === "drag") {
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + s.dx, cy + s.dy, { steps: 12 });
      await page.mouse.up();
    } else if (s.kind === "wheel") {
      await page.mouse.move(cx, cy);
      for (let k = 0; k < 3; k++) await page.mouse.wheel(0, s.dy / 3);
    } else {
      await page.evaluate((flag) => (window as any).__c360MapPerf.toggleIssueFlag(flag), s.flag);
    }
    if (settle) await settle(page);
    else await page.waitForTimeout(2000);
    const got = await page.evaluate((t0) => {
      const p = (window as any).__c360MapPerf;
      const causes = p.causes.filter((c: { t: number; kind: string }) => c.t >= t0 && (c.kind === "camera" || c.kind === "filter"));
      const cause = causes[causes.length - 1];
      const renders = p.renders.filter((r: { t: number }) => cause && r.t >= cause.t);
      if (!cause || renders.length === 0) return null;
      const last = renders[renders.length - 1];
      return { ms: last.t - cause.t, cells: last.cells, dots: last.dots };
    }, before);
    if (got) samples.push({ kind: s.kind === "filter" ? "filter" : "camera", ...got });
    else unchanged++;
  }
  return { samples, unchanged };
}
