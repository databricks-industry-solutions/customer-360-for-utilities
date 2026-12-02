// The demo tour's overlay: caption card + controls, fake cursor, spotlight
// ring. Lazy-loaded; mounted only while a tour runs. Any real click, scroll
// or key press outside the tour's own controls pauses it and hands the app
// to the viewer; Resume puts the chapter back and carries on.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { deleteFocusGroup } from "../appState";
import { INITIAL_VIEW } from "../mapConstants";
import { TourPlayer } from "./player";
import { appDemo, mapDemo, TOUR_SPEEDS, type DemoRequest } from "./registry";
import { TOURS } from "./tours/main";
import type { Cast, Target, TourCtx } from "./types";
import "./demo.css";

// The first visible element with this anchor (Explorer stays mounted while
// hidden, so a hidden copy can exist).
function findAnchor(name: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${CSS.escape(name)}"]`)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && !el.closest(".is-hidden")) return el;
  }
  return null;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function resolveTarget(t: Target, ctx: TourCtx): Promise<{ x: number; y: number } | null> {
  if ("el" in t) {
    const el = findAnchor(t.el);
    if (!el) return null;
    if (t.scroll) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      await pause(700);
    }
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2 };
  }
  const at = t.at(ctx);
  return at ? ctx.map.project(at) : null;
}

async function loadCast(): Promise<Cast> {
  try {
    const r = await fetch(`/api/demo/cast?lat=${INITIAL_VIEW.latitude}&lon=${INITIAL_VIEW.longitude}`);
    if (!r.ok) throw new Error(`cast ${r.status}`);
    return (await r.json()) as Cast;
  } catch (e) {
    // The chapters that need an entity are skipped; the rest still play.
    console.error("[demo] cast unavailable:", e);
    return {};
  }
}

// Both handles registered (App's at once, the map's on its first render).
async function appReady(): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (appDemo() && mapDemo()) return true;
    await pause(100);
  }
  return false;
}

export default function DemoTour({ request, onClose }: { request: DemoRequest; onClose: () => void }) {
  const tour = TOURS[request.tour] ?? TOURS.main;
  const [player, setPlayer] = useState<TourPlayer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const saved = useRef<string[]>([]);
  // The groups the tour saved are deleted, silently, when it ends or closes;
  // the viewer's own are never touched.
  const removeSaved = () => {
    const ids = saved.current.splice(0);
    for (const id of ids) void deleteFocusGroup(id);
  };

  useEffect(() => {
    let live = true;
    let p: TourPlayer | null = null;
    void (async () => {
      const [cast, ready] = await Promise.all([loadCast(), appReady()]);
      if (!live) return;
      if (!ready) { setFailed("The app didn't finish loading, so the tour can't start."); return; }
      p = new TourPlayer({ tour, cast, mode: request.mode, resolveTarget, onGroupSaved: (id) => saved.current.push(id) });
      if (request.speed) p.setSpeed(request.speed);
      setPlayer(p);
      p.start();
    })();
    // Unmounting (closed, or started over) removes the groups it saved.
    return () => { live = false; p?.stop(); removeSaved(); };
  }, [tour, request.mode, request.speed]);

  const close = () => { player?.stop(); removeSaved(); onClose(); };

  const st = useSyncExternalStore(player?.subscribe ?? noopSubscribe, () => player?.state ?? null);
  useEffect(() => { if (st?.phase === "done") removeSaved(); }, [st?.phase]);

  // Real input outside the tour's controls pauses it.
  useEffect(() => {
    if (!player) return;
    const onInput = (e: Event) => {
      if (!e.isTrusted) return;
      if (e.target instanceof Element && e.target.closest(".demo-ui")) return;
      const ph = player.state.phase;
      if (ph === "playing" || ph === "next" || ph === "stalled") player.pause();
    };
    const opts = { capture: true, passive: true } as const;
    window.addEventListener("pointerdown", onInput, opts);
    window.addEventListener("wheel", onInput, opts);
    window.addEventListener("keydown", onInput, opts);
    return () => {
      window.removeEventListener("pointerdown", onInput, opts);
      window.removeEventListener("wheel", onInput, opts);
      window.removeEventListener("keydown", onInput, opts);
    };
  }, [player]);

  const spotRect = useAnchorRect(st?.spot ?? null);
  const reduced = useMemo(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false, []);
  const [bubbleEl, bubbleRef] = useState<HTMLDivElement | null>(null);
  const bubbleSize = useElementSize(bubbleEl);

  if (failed) {
    return (
      <div className="demo-ui demo-bubble demo-bubble-error" role="dialog" aria-label="Tour" style={centred(bubbleSize)}>
        <div className="demo-caption">{failed}</div>
        <div className="demo-actions"><button type="button" className="demo-btn" onClick={onClose}>Close</button></div>
      </div>
    );
  }
  if (!player || !st) {
    return (
      <div className="demo-ui demo-bar" role="status">
        <span className="demo-spinner" />
        <span className="demo-title">Getting the tour ready…</span>
      </div>
    );
  }

  const chapters = tour.chapters;
  const paused = st.phase === "paused";
  const done = st.phase === "done" || st.phase === "error";
  const glide = (ms: number) => (reduced ? 0 : ms);
  const caption = st.phase === "stalled" ? "Still loading… the tour carries on when it's ready."
    : st.phase === "done" ? "That's the tour. Everything you saw is live, so keep exploring."
    : st.phase === "error" ? `The tour stopped: ${st.error}`
    : st.caption;
  // The caption sits next to whatever the tour is doing.
  const pos = done || !st.caption ? centred(bubbleSize)
    : st.cursor ? besidePoint(st.cursor, bubbleSize)
    : spotRect ? besideRect(spotRect, bubbleSize)
    : centred(bubbleSize);
  const moveMs = glide(st.cursor?.ms ?? 300);

  return (
    <>
      {st.drag && (
        <div
          className="demo-drag"
          aria-hidden
          style={{
            left: Math.min(st.drag.x0, st.drag.x1), top: Math.min(st.drag.y0, st.drag.y1),
            width: Math.abs(st.drag.x1 - st.drag.x0), height: Math.abs(st.drag.y1 - st.drag.y0),
            transformOrigin: `${st.drag.x1 >= st.drag.x0 ? "left" : "right"} ${st.drag.y1 >= st.drag.y0 ? "top" : "bottom"}`,
            animationDuration: `${glide(st.drag.ms)}ms`,
          }}
        />
      )}
      {st.cursor && (
        <div
          className="demo-cursor"
          aria-hidden
          style={{ transform: `translate(${st.cursor.x}px, ${st.cursor.y}px)`, transitionDuration: `${glide(st.cursor.ms)}ms` }}
        >
          <svg width="22" height="26" viewBox="0 0 22 26">
            <path d="M2 2 L2 21 L7 16.5 L10.5 24 L14 22.5 L10.5 15 L17 15 Z" fill="#fff" stroke="#111" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          {st.cursor.click > 0 && <span key={st.cursor.click} className="demo-ripple" />}
        </div>
      )}
      {spotRect && !paused && (
        <div
          className="demo-spot"
          aria-hidden
          style={{ left: spotRect.left - 6, top: spotRect.top - 6, width: spotRect.width + 12, height: spotRect.height + 12 }}
        />
      )}
      {!paused && (caption || done) && (
        <div
          ref={bubbleRef}
          className={`demo-ui demo-bubble${st.phase === "error" ? " demo-bubble-error" : ""}`}
          role="dialog"
          aria-label={tour.title}
          style={{ ...pos, transitionDuration: `${moveMs}ms` }}
        >
          <div className="demo-caption" aria-live="polite">{caption}</div>
          {(st.phase === "next" || st.phase === "stalled" || done) && !request.record && (
            <div className="demo-actions">
              {st.mode === "step" && st.phase === "next" && (
                <button type="button" className="demo-btn" onClick={() => player.back()}>‹ Back</button>
              )}
              {st.phase === "next" && <button type="button" className="demo-btn primary" onClick={() => player.next()}>Next ›</button>}
              {st.phase === "stalled" && <button type="button" className="demo-btn" onClick={() => player.next()}>Skip step ›</button>}
              {done && <button type="button" className="demo-btn primary" onClick={() => player.start()}>↺ Replay</button>}
              {done && <button type="button" className="demo-btn" onClick={close}>Close</button>}
            </div>
          )}
          {st.timer && <div className="demo-timer"><span key={st.timer.key} style={{ animationDuration: `${st.timer.ms}ms` }} /></div>}
        </div>
      )}
      {!request.record && (
        <div className={`demo-ui demo-bar${paused ? " is-paused" : ""}`} role="toolbar" aria-label="Tour controls">
          {paused ? (
            <button type="button" className="demo-btn primary" onClick={() => player.resume()}>▶ Resume</button>
          ) : done ? (
            <button type="button" className="demo-btn" onClick={() => player.start()} aria-label="Replay">↺</button>
          ) : (
            <button type="button" className="demo-btn demo-icon" onClick={() => player.pause()} aria-label="Pause">❚❚</button>
          )}
          <span className="demo-title">
            {paused ? "Paused · the app is yours" : done ? tour.title : `${st.chapter + 1}/${chapters.length} · ${st.title}`}
          </span>
          <div className="demo-dots" role="tablist" aria-label="Chapters">
            {chapters.map((c, i) => (
              <button
                key={c.id}
                type="button"
                role="tab"
                aria-selected={i === st.chapter}
                className={`demo-dot${i === st.chapter ? " active" : ""}${i < st.chapter ? " seen" : ""}`}
                title={c.title}
                aria-label={`Chapter ${i + 1}: ${c.title}`}
                onClick={() => player.jump(i)}
              />
            ))}
          </div>
          <select className="demo-select" aria-label="Speed" value={st.speed} onChange={(e) => player.setSpeed(Number(e.target.value))}>
            {(TOUR_SPEEDS.includes(st.speed) ? TOUR_SPEEDS : [...TOUR_SPEEDS, st.speed]).map((s) => <option key={s} value={s}>{s}×</option>)}
          </select>
          <select className="demo-select" aria-label="Mode" value={st.mode} onChange={(e) => player.setMode(e.target.value as "auto" | "step")}>
            <option value="auto">Auto</option>
            <option value="step">Step</option>
          </select>
          <button type="button" className="demo-btn demo-icon" onClick={close} aria-label="Close the tour">✕</button>
        </div>
      )}
    </>
  );
}

type Size = { w: number; h: number };
type Pos = { left: number; top: number };
const GAP = 22, EDGE = 12;
const clampPos = (left: number, top: number, { w, h }: Size): Pos => ({
  left: Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE)),
  top: Math.max(EDGE, Math.min(top, window.innerHeight - h - 70)),
});
// Below-right of the pointer; flipped left or above when it would run off.
function besidePoint(p: { x: number; y: number }, size: Size): Pos {
  const left = p.x + GAP + size.w > window.innerWidth - EDGE ? p.x - GAP - size.w : p.x + GAP;
  const top = p.y + GAP + size.h > window.innerHeight - 70 ? p.y - GAP - size.h : p.y + GAP;
  return clampPos(left, top, size);
}
// Under the element, else above, else to its left.
function besideRect(r: DOMRect, size: Size): Pos {
  if (r.bottom + GAP + size.h < window.innerHeight - 70) return clampPos(r.left, r.bottom + GAP, size);
  if (r.top - GAP - size.h > EDGE) return clampPos(r.left, r.top - GAP - size.h, size);
  return clampPos(r.left - GAP - size.w, r.top, size);
}
// Over the top third of the map.
function centred(size: Size): Pos {
  const map = document.querySelector(".maplibregl-map")?.getBoundingClientRect();
  const r = map && map.width > 0 ? map : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  return clampPos(r.left + (r.width - size.w) / 2, r.top + r.height * 0.18, size);
}

// The element's size, watched by one observer per element (it's a callback
// ref's state, so a re-render doesn't rebuild the observer).
function useElementSize(el: HTMLElement | null): Size {
  const [size, setSize] = useState<Size>({ w: 360, h: 80 });
  useLayoutEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.offsetWidth, h = el.offsetHeight;
      setSize((p) => (p.w === w && p.h === h ? p : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return size;
}

const noopSubscribe = () => () => {};

// The anchor's rect, kept current while it moves (drawer scroll, layout).
function useAnchorRect(name: string | null): DOMRect | null {
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!name) { setRect(null); return; }
    const tick = () => {
      const r = findAnchor(name)?.getBoundingClientRect() ?? null;
      setRect((prev) => (prev && r && prev.x === r.x && prev.y === r.y && prev.width === r.width && prev.height === r.height ? prev : r));
    };
    tick();
    const id = setInterval(tick, 200);
    return () => clearInterval(id);
  }, [name]);
  return rect;
}
