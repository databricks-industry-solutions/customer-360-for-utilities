// Plays a tour against the live app. No DOM
// here: the overlay supplies target resolution, so the state machine can be
// unit tested with a fake clock.
import { appDemo, liveApp, liveMap, loadsInFlight, mapDemo, type MapDemoStatus } from "./registry";
import type { Cast, Step, Target, Tour, TourCtx } from "./types";

export type Phase = "playing" | "paused" | "next" | "stalled" | "done" | "error";
export type Mode = "auto" | "step";

export interface PlayerState {
  phase: Phase;
  chapter: number;
  step: number;
  title: string;
  caption: string;
  // Viewport pixels; `click` bumps on each fake click (the ripple's key);
  // `ms` is the glide to this point (0 = appear here).
  cursor: { x: number; y: number; click: number; ms: number } | null;
  // The box being drawn by a drag step, viewport pixels.
  drag: { x0: number; y0: number; x1: number; y1: number; ms: number } | null;
  // The auto-advance countdown on the caption (key restarts the bar).
  timer: { ms: number; key: number } | null;
  spot: string | null;
  speed: number;
  mode: Mode;
  error: string | null;
}

export interface PlayerOptions {
  tour: Tour;
  cast: Cast;
  mode: Mode;
  resolveTarget: (t: Target, ctx: TourCtx) => Promise<{ x: number; y: number } | null>;
  onGroupSaved: (id: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
}

const CURSOR_MS = 550;
export const CLICK_MS = 220;
export const DRAG_MS = 850;
export const SETTLE_TIMEOUT_MS = 20_000;

// Reading time for a caption: about 4½ words a second, plus a beat.
export function dwellFor(step: Step): number {
  if (step.dwellMs != null) return step.dwellMs;
  const words = step.caption.trim().split(/\s+/).length;
  return Math.min(6_500, Math.max(2_400, 900 + words * 230));
}

const IDLE_STATUS: MapDemoStatus = {
  moving: false, zoom: 0, cellsLoading: false, cellCount: 0, focusActive: false, focusReady: false,
  canSave: false, drillOpen: false, asking: false, lastAnswer: "none",
};

class Cancelled extends Error {}

export class TourPlayer {
  private run = 0;
  private clicks = 0;
  private timers = 0;
  private replaying = false;
  private choice: ((v: "go" | "cancel") => void) | null = null;
  private listeners = new Set<() => void>();
  private st: PlayerState;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly memo: Record<string, unknown> = {};

  constructor(private readonly o: PlayerOptions) {
    this.sleepFn = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? (() => performance.now());
    this.pollMs = o.pollMs ?? 150;
    this.st = {
      phase: "paused", chapter: 0, step: 0, title: o.tour.chapters[0]?.title ?? "", caption: "",
      cursor: null, drag: null, timer: null, spot: null, speed: 1, mode: o.mode, error: null,
    };
  }

  get state(): PlayerState { return this.st; }
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  private set(p: Partial<PlayerState>) { this.st = { ...this.st, ...p }; this.listeners.forEach((l) => l()); }

  start(): void {
    // A fresh run: nothing carried over from the last one (its saved group
    // is gone, its hot spot may be stale).
    for (const k of Object.keys(this.memo)) delete this.memo[k];
    void this.go(0, 0);
  }
  // Stops at once; the position is kept for resume.
  pause(): void {
    if (this.st.phase === "paused" || this.st.phase === "done" || this.st.phase === "error") return;
    this.cancel();
    this.set({ phase: "paused", cursor: null, drag: null, timer: null });
  }
  resume(): void { void this.go(this.st.chapter, this.st.step); }
  jump(chapter: number): void { void this.go(chapter, 0); }
  // Step mode's Next, or Skip on a stalled step.
  next(): void { this.choice?.("go"); }
  back(): void {
    const { chapter, step } = this.st;
    if (step > 0) { void this.go(chapter, step - 1); return; }
    // The previous chapter that plays on this dataset.
    for (let c = chapter - 1; c >= 0; c--) {
      if (this.playable(c)) { void this.go(c, 0); return; }
    }
  }
  setSpeed(speed: number): void { this.set({ speed }); }
  setMode(mode: Mode): void {
    this.set({ mode });
    // Leaving step mode while it waits for Next carries on.
    if (mode === "auto" && this.st.phase === "next") this.next();
  }
  stop(): void { this.cancel(); this.set({ phase: "done", cursor: null, drag: null, timer: null, spot: null }); }

  private cancel() {
    this.run++;
    const c = this.choice;
    this.choice = null;
    c?.("cancel");
  }

  private playable(c: number): boolean {
    return !this.o.tour.chapters[c].needs?.some((r) => !this.o.cast[r]);
  }

  private ctx(token: number): TourCtx {
    if (!appDemo() || !mapDemo()) throw new Error("The app isn't ready for the tour yet.");
    return {
      app: liveApp, map: liveMap, cast: this.o.cast, memo: this.memo,
      dur: (ms) => (this.replaying ? 0 : Math.round(ms / this.st.speed)),
      savedGroup: (id) => this.o.onGroupSaved(id),
      wait: (ms) => this.wait(token, ms),
    };
  }

  private check(token: number) { if (token !== this.run) throw new Cancelled(); }

  // Sliced, so a pause cancels within one slice.
  private async wait(token: number, ms: number) {
    const end = this.now() + ms;
    for (;;) {
      this.check(token);
      const left = end - this.now();
      if (left <= 0) return;
      await this.sleepFn(Math.min(100, left));
    }
  }

  private waitChoice(token: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.choice = (v) => {
        this.choice = null;
        if (v === "cancel" || token !== this.run) reject(new Cancelled());
        else resolve();
      };
    });
  }

  // Map still, drawer loads done, and the step's own check — twice in a row,
  // so a load that starts right after an action is caught. False on timeout.
  private async settle(token: number, step: Step | null, ctx: TourCtx, timeoutMs: number, stop?: () => boolean): Promise<boolean> {
    const end = this.now() + timeoutMs;
    let streak = 0;
    for (;;) {
      this.check(token);
      if (stop?.()) return false;
      const s = mapDemo()?.status() ?? IDLE_STATUS;
      const ok = !s.moving && loadsInFlight() === 0 && (step?.doneWhen ? step.doneWhen(s, ctx) : true);
      streak = ok ? streak + 1 : 0;
      if (streak >= 2) return true;
      if (this.now() >= end) return false;
      await this.sleepFn(this.pollMs);
    }
  }

  private async go(chapter: number, step: number) {
    this.cancel();
    const token = this.run;
    try {
      await this.loop(token, chapter, step);
    } catch (e) {
      if (e instanceof Cancelled) return;
      console.error("[demo]", e);
      this.set({ phase: "error", error: e instanceof Error ? e.message : String(e), cursor: null, drag: null, timer: null });
    }
  }

  private async loop(token: number, fromChapter: number, fromStep: number) {
    const chapters = this.o.tour.chapters;
    for (let c = fromChapter; c < chapters.length; c++) {
      const ch = chapters[c];
      if (!this.playable(c)) continue;
      const start = c === fromChapter ? Math.min(fromStep, ch.steps.length - 1) : 0;
      const ctx = this.ctx(token);
      this.set({
        phase: "playing", chapter: c, step: start, title: ch.title, cursor: null, drag: null, timer: null, spot: null,
        caption: start > 0 ? "Getting back to where you were…" : this.st.caption,
      });
      // The chapter's starting state (animated when starting the chapter,
      // instant when getting back to a step), then its earlier steps
      // without pauses.
      this.replaying = start > 0;
      try {
        await ch.setup(ctx);
        this.check(token);
        await this.settle(token, null, ctx, SETTLE_TIMEOUT_MS);
        for (let i = 0; i < start; i++) {
          await ch.steps[i].action?.(ctx);
          this.check(token);
          await this.settle(token, ch.steps[i], ctx, ch.steps[i].timeoutMs ?? SETTLE_TIMEOUT_MS);
        }
      } finally {
        // Not when a newer run has taken over (it set its own).
        if (token === this.run) this.replaying = false;
      }
      for (let i = start; i < ch.steps.length; i++) {
        const s = ch.steps[i];
        this.set({ phase: "playing", step: i, caption: s.caption, spot: s.spot ?? null });
        if (s.drag) {
          const a = await this.o.resolveTarget(s.drag.from, ctx);
          const b = a && await this.o.resolveTarget(s.drag.to, ctx);
          this.check(token);
          if (a && b) {
            await this.point(token, a, true);
            const ms = DRAG_MS / this.st.speed;
            this.set({ cursor: { ...b, click: this.clicks, ms }, drag: { x0: a.x, y0: a.y, x1: b.x, y1: b.y, ms } });
            await this.wait(token, ms + 60);
          }
        } else if (s.cursor) {
          const p = await this.o.resolveTarget(s.cursor, ctx);
          this.check(token);
          if (p) await this.point(token, p, s.click !== false);
        }
        await s.action?.(ctx);
        this.check(token);
        const ok = await this.settle(token, s, ctx, s.timeoutMs ?? SETTLE_TIMEOUT_MS);
        if (this.st.drag) this.set({ drag: null });
        if (!ok) {
          // Still loading: the viewer can wait it out (it carries on by
          // itself if it finishes) or skip.
          this.set({ phase: "stalled" });
          let skipped = false;
          const skip = this.waitChoice(token).then(() => { skipped = true; });
          await Promise.race([skip, this.settle(token, s, ctx, 10 * 60_000, () => skipped)]);
          this.choice = null;
          this.set({ phase: "playing" });
          // Skipped: straight on. Caught up: Next or reading time as usual.
          if (skipped) continue;
        }
        if (this.st.mode === "step") {
          this.set({ phase: "next" });
          await this.waitChoice(token);
          this.set({ phase: "playing" });
        } else {
          const ms = dwellFor(s) / this.st.speed;
          this.set({ timer: { ms, key: ++this.timers } });
          await this.wait(token, ms);
          this.set({ timer: null });
        }
      }
    }
    this.check(token);
    this.set({ phase: "done", cursor: null, drag: null, timer: null, spot: null });
  }

  // Glide the cursor to p (or appear there, the first time), then click.
  private async point(token: number, p: { x: number; y: number }, click: boolean) {
    const first = !this.st.cursor;
    const ms = first ? 0 : CURSOR_MS / this.st.speed;
    this.set({ cursor: { x: p.x, y: p.y, click: this.st.cursor?.click ?? this.clicks, ms } });
    await this.wait(token, first ? 220 / this.st.speed : ms);
    if (click) {
      this.set({ cursor: { x: p.x, y: p.y, click: ++this.clicks, ms: 0 } });
      await this.wait(token, CLICK_MS);
    }
  }
}
