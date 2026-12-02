// The demo tour (client/src/demo): the player's state machine on a fake
// clock, and the main tour's anchors against the components that render them.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TourPlayer, dwellFor, type PlayerOptions } from "../../client/src/demo/player";
import { registerAppDemo, registerMapDemo, type AppDemoHandle, type MapDemoHandle, type MapDemoStatus } from "../../client/src/demo/registry";
import { MAIN_TOUR } from "../../client/src/demo/tours/main";
import type { Tour } from "../../client/src/demo/types";
import { NAV_ITEMS } from "../../client/src/nav/navConfig";

let t = 0;
let status: MapDemoStatus;
const log: string[] = [];
const app = {
  navigate: (v: string) => log.push(`nav:${v}`), activeView: () => "explorer",
  openSubject: () => {}, closeDrawer: () => {}, drawerOpen: () => false,
  focusPremise: () => {}, showLocations: () => {},
} satisfies AppDemoHandle;
const map = {
  reset: () => log.push("reset"), frameTerritory: () => {}, flyTo: () => {}, setGrain: () => {},
  hottestCell: () => null, selectCell: () => true, selectShape: () => {}, saveGroup: async () => "g1",
  ask: () => {}, setAskText: () => {}, project: () => ({ x: 1, y: 2 }), status: () => status,
} satisfies MapDemoHandle;

let unregister: (() => void)[] = [];
beforeEach(() => {
  t = 0;
  log.length = 0;
  status = { moving: false, zoom: 9, cellsLoading: false, cellCount: 10, focusActive: false, focusReady: false, canSave: false, drillOpen: false, asking: false, lastAnswer: "none" };
  unregister = [registerAppDemo(app), registerMapDemo(() => map)];
});
afterEach(() => unregister.forEach((u) => u()));

// Each sleep advances the fake clock and yields one macrotask, so a test's
// tick(n) lets about n sleeps happen.
const macrotask = () => new Promise((r) => setTimeout(r, 0));
const sleep = async (ms: number) => { t += ms; await macrotask(); };
const tick = async (n: number) => { for (let i = 0; i < n; i++) await macrotask(); };

function player(tour: Tour, extra: Partial<PlayerOptions> = {}) {
  return new TourPlayer({
    tour, cast: {}, mode: "auto", sleep, now: () => t, pollMs: 150,
    resolveTarget: async () => ({ x: 5, y: 5 }), onGroupSaved: () => {}, ...extra,
  });
}

const twoChapters: Tour = {
  id: "t", title: "T",
  chapters: [
    { id: "a", title: "A", setup: () => { log.push("setup:a"); }, steps: [
      { id: "a1", caption: "one", action: () => { log.push("a1"); } },
      { id: "a2", caption: "two", action: () => { log.push("a2"); }, dwellMs: 60_000 },
    ] },
    { id: "b", title: "B", needs: ["pv"], setup: () => { log.push("setup:b"); }, steps: [{ id: "b1", caption: "b", action: () => { log.push("b1"); } }] },
    { id: "c", title: "C", setup: () => { log.push("setup:c"); }, steps: [{ id: "c1", caption: "c", action: () => { log.push("c1"); } }] },
  ],
};

describe("TourPlayer", () => {
  it("plays every chapter in order, skipping one whose cast role is missing", async () => {
    const p = player(twoChapters);
    p.start();
    await tick(2_000);
    expect(log).toEqual(["setup:a", "a1", "a2", "setup:c", "c1"]);
    expect(p.state.phase).toBe("done");
  });

  it("pauses at once, and resume re-runs the chapter's setup and replays its earlier steps", async () => {
    const p = player(twoChapters);
    p.start();
    await tick(100);
    expect(p.state.step).toBe(1); // dwelling on a2 (60 s)
    p.pause();
    expect(p.state.phase).toBe("paused");
    log.length = 0;
    p.resume();
    await tick(2_000);
    // Setup, a1 replayed without a pause, then a2 played for real.
    expect(log.slice(0, 3)).toEqual(["setup:a", "a1", "a2"]);
    expect(p.state.phase).toBe("done");
  });

  it("waits for doneWhen, and offers Skip when a step stalls", async () => {
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A", setup: () => {}, steps: [
      { id: "slow", caption: "slow", doneWhen: (s) => s.focusReady, timeoutMs: 1_000 },
      { id: "after", caption: "after", action: () => { log.push("after"); } },
    ] }] };
    const p = player(tour);
    p.start();
    await tick(30);
    expect(p.state.phase).toBe("stalled");
    expect(log).toEqual([]);
    p.next(); // Skip
    await tick(30);
    expect(log).toEqual(["after"]);
  });

  it("a stalled step carries on by itself once the app catches up", async () => {
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A", setup: () => {}, steps: [
      { id: "slow", caption: "slow", doneWhen: (s) => s.focusReady, timeoutMs: 1_000 },
      { id: "after", caption: "after", action: () => { log.push("after"); } },
    ] }] };
    const p = player(tour);
    p.start();
    await tick(30);
    expect(p.state.phase).toBe("stalled");
    status = { ...status, focusReady: true };
    await tick(30);
    expect(log).toEqual(["after"]);
  });

  it("doesn't move on while the map is moving", async () => {
    status = { ...status, moving: true };
    const p = player(twoChapters);
    p.start();
    await tick(60); // well inside setup's 20 s settle timeout
    expect(log).toEqual(["setup:a"]);
    status = { ...status, moving: false };
    await tick(30);
    expect(log).toContain("a1");
  });

  it("in step mode waits for Next after each step", async () => {
    const p = player(twoChapters, { mode: "step" });
    p.start();
    await tick(30);
    expect(log).toEqual(["setup:a", "a1"]);
    expect(p.state.phase).toBe("next");
    p.next();
    await tick(30);
    expect(log).toEqual(["setup:a", "a1", "a2"]);
  });

  it("Back from a chapter's first step skips a chapter this dataset can't play", async () => {
    const p = player(twoChapters, { mode: "step" });
    p.jump(2);
    await tick(30);
    expect(p.state.phase).toBe("next");
    log.length = 0;
    p.back(); // chapter b needs a pv role the cast doesn't have
    await tick(30);
    expect(log).toEqual(["setup:a", "a1"]);
    expect(p.state.chapter).toBe(0);
  });

  it("in step mode, a stalled step that catches up still waits for Next", async () => {
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A", setup: () => {}, steps: [
      { id: "slow", caption: "slow", doneWhen: (s) => s.focusReady, timeoutMs: 1_000 },
      { id: "after", caption: "after", action: () => { log.push("after"); } },
    ] }] };
    const p = player(tour, { mode: "step" });
    p.start();
    await tick(30);
    expect(p.state.phase).toBe("stalled");
    status = { ...status, focusReady: true };
    await tick(30);
    expect(p.state.phase).toBe("next");
    expect(log).toEqual([]);
    p.next();
    await tick(30);
    expect(log).toEqual(["after"]);
  });

  it("animates a chapter's setup when starting it, and snaps it when resuming", async () => {
    const durs: number[] = [];
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A",
      setup: (ctx) => { durs.push(ctx.dur(1_000)); },
      steps: [
        { id: "a1", caption: "one" },
        { id: "a2", caption: "two", dwellMs: 60_000 },
      ] }] };
    const p = player(tour);
    p.start();
    await tick(100);
    expect(p.state.step).toBe(1);
    p.pause();
    p.resume();
    await tick(30);
    expect(durs).toEqual([1_000, 0]);
  });

  it("an action's waits stop when the viewer takes over", async () => {
    let typed = 0;
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A", setup: () => {}, steps: [
      { id: "type", caption: "typing", action: async (ctx) => { for (let i = 0; i < 50; i++) { typed++; await ctx.wait(100); } } },
    ] }] };
    const p = player(tour);
    p.start();
    await tick(20);
    p.pause();
    const at = typed;
    await tick(100);
    expect(at).toBeGreaterThan(0);
    expect(typed).toBe(at);
  });

  it("jumps to a chapter", async () => {
    const p = player(twoChapters);
    p.jump(2);
    await tick(100);
    expect(log).toEqual(["setup:c", "c1"]);
  });

  it("a drag step draws its box from one point to the other, then clears it", async () => {
    const seen: string[] = [];
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A", setup: () => {}, steps: [
      { id: "d", caption: "drag", drag: { from: { el: "x" }, to: { el: "y" } }, action: () => { log.push("drop"); }, dwellMs: 0 },
    ] }] };
    let n = 0;
    const p = player(tour, { resolveTarget: async () => (n++ === 0 ? { x: 10, y: 20 } : { x: 110, y: 90 }) });
    p.subscribe(() => { const d = p.state.drag; if (d) seen.push(`${d.x0},${d.y0}>${d.x1},${d.y1}`); });
    p.start();
    await tick(200);
    expect(seen[0]).toBe("10,20>110,90");
    expect(log).toEqual(["drop"]);
    expect(p.state.drag).toBeNull();
    expect(p.state.phase).toBe("done");
  });

  it("calls the map's current handle, not the one from the chapter's start", async () => {
    let render = 1;
    unregister.push(registerMapDemo(() => { const r = render; return { ...map, ask: () => { log.push(`ask@${r}`); } }; }));
    const tour: Tour = { id: "t", title: "T", chapters: [{ id: "a", title: "A", setup: () => { render = 2; }, steps: [
      { id: "s", caption: "x", action: ({ map: m }) => m.ask("q"), dwellMs: 0 },
    ] }] };
    const p = player(tour);
    p.start();
    await tick(100);
    expect(log).toEqual(["ask@2"]);
  });

  it("dwell grows with the caption, within bounds", () => {
    expect(dwellFor({ id: "a", caption: "short" })).toBe(2_400);
    expect(dwellFor({ id: "a", caption: Array(100).fill("word").join(" ") })).toBe(6_500);
    expect(dwellFor({ id: "a", caption: "x", dwellMs: 1_234 })).toBe(1_234);
  });
});

// Every anchor a tour points at is rendered somewhere (data-tour="…").
describe("tour anchors", () => {
  const src = join(__dirname, "../../client/src");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".tsx")) files.push(p);
    }
  };
  walk(src);
  const text = files.map((f) => readFileSync(f, "utf8")).join("\n");
  const anchors = new Set([...text.matchAll(/data-tour="([^"]+)"/g)].map((m) => m[1]));
  // NavRail renders data-tour={`nav-${item.id}`}.
  if (text.includes("data-tour={`nav-${item.id}`}")) for (const n of NAV_ITEMS) anchors.add(`nav-${n.id}`);

  it("are all rendered", () => {
    const used = new Set<string>();
    for (const c of MAIN_TOUR.chapters) {
      for (const s of c.steps) {
        if (s.cursor && "el" in s.cursor) used.add(s.cursor.el);
        if (s.spot) used.add(s.spot);
      }
    }
    expect([...used].filter((a) => !anchors.has(a))).toEqual([]);
  });
});
