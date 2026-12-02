// The demo tour drives the real app through these handles, over the paths
// the UI already uses. App and ExplorerMap register theirs; the tour
// reads them. Nothing here is used unless a tour is running, and this module
// is small on purpose: the app imports it eagerly, the tour itself is lazy.
import type { InspectorSubject } from "../PremiseInspector";

export type LatLon = { lat: number; lon: number };

export interface AppDemoHandle {
  navigate(view: string): void;
  activeView(): string;
  openSubject(s: InspectorSubject): void;
  closeDrawer(): void;
  drawerOpen(): boolean;
  // Fly the map to one premise and open its rail card (the drawer's location
  // switcher path).
  focusPremise(premiseNumber: string, at: LatLon): void;
  // Fit the map to these sites; with an account, open that customer's rail
  // card too (the drawer's "Show all locations" path).
  showLocations(points: LatLon[], account?: string): void;
}

export interface MapDemoStatus {
  moving: boolean;
  zoom: number;
  cellsLoading: boolean;
  cellCount: number;
  focusActive: boolean;
  // The cohort's map layers and rail figures have landed.
  focusReady: boolean;
  canSave: boolean;
  drillOpen: boolean;
  asking: boolean;
  lastAnswer: "none" | "thinking" | "done" | "error";
}

export interface MapDemoHandle {
  // Back to the default map: no focus, drill, chat, filters or open panels;
  // Complaint volume at Premise grain. The camera stays where it is.
  reset(): void;
  frameTerritory(durationMs: number): void;
  flyTo(at: LatLon, zoom: number, durationMs: number): void;
  setGrain(g: "premise" | "customer"): void;
  // The reddest populated hex on screen (the layer's own value).
  hottestCell(): { h3: string; at: LatLon } | null;
  // Same as clicking a populated hex (one picked at another zoom maps to the
  // hex under its centre at this zoom). False when it isn't on screen.
  selectCell(h3: string): boolean;
  // Same as finishing a box drag: the shape becomes the focus group.
  selectShape(ring: [number, number][]): void;
  // Saves the current focus group; its id, or null when the save failed.
  saveGroup(name: string): Promise<string | null>;
  ask(question: string): void;
  // What the chat box shows (the tour types its question in first).
  setAskText(text: string): void;
  // A map point in viewport pixels, or null when off screen.
  project(at: LatLon): { x: number; y: number } | null;
  status(): MapDemoStatus;
}

let appHandle: AppDemoHandle | null = null;
let mapHandle: (() => MapDemoHandle) | null = null;

export function registerAppDemo(h: AppDemoHandle): () => void {
  appHandle = h;
  return () => { if (appHandle === h) appHandle = null; };
}
// A getter, so the tour always calls the map's latest render.
export function registerMapDemo(get: () => MapDemoHandle): () => void {
  mapHandle = get;
  return () => { if (mapHandle === get) mapHandle = null; };
}
export function appDemo(): AppDemoHandle | null { return appHandle; }
export function mapDemo(): MapDemoHandle | null { return mapHandle?.() ?? null; }

// A handle that forwards every call to the one registered now. The map's
// handle is rebuilt each render, closing over that render's state, so a copy
// kept across a chapter would act on stale state (ask with a focus group
// that was cleared since, save before the group existed).
function live<T extends object>(get: () => T | null, what: string): T {
  return new Proxy({} as T, {
    get: (_t, key) => (...args: unknown[]) => {
      const h = get();
      if (!h) throw new Error(`The ${what} isn't available to the tour.`);
      return (h[key as keyof T] as (...a: unknown[]) => unknown)(...args);
    },
  });
}
export const liveApp: AppDemoHandle = live(appDemo, "app");
export const liveMap: MapDemoHandle = live(mapDemo, "map");

// Drawer (entity) loads in flight: a tour step waits for them to settle.
let inflight = 0;
export function trackLoad<T>(p: Promise<T>): Promise<T> {
  inflight++;
  void p.finally(() => { inflight--; }).catch(() => {});
  return p;
}
export function loadsInFlight(): number { return inflight; }

// ?demo=<tour>[&mode=step][&record=1][&speed=N], read once at load like the
// drawer's ?premise= deep link. speed goes past the menu's 2× for the
// Playwright replay (tests/e2e/demo.spec.ts).
// startedAt: set by the in-app launchers, so a second start remounts the tour.
export interface DemoRequest { tour: string; mode: "auto" | "step"; record: boolean; speed?: number; startedAt?: number }
// The speed menu (the tour's control bar and Settings).
export const TOUR_SPEEDS = [1, 1.5, 2];
export function demoFromUrl(): DemoRequest | null {
  const q = new URLSearchParams(window.location.search);
  const tour = q.get("demo");
  if (!tour) return null;
  const speed = Number(q.get("speed"));
  return {
    // Record mode hides the controls, so it always plays straight through.
    tour, mode: q.get("mode") === "step" && q.get("record") !== "1" ? "step" : "auto", record: q.get("record") === "1",
    speed: Number.isFinite(speed) && speed >= 0.5 && speed <= 20 ? speed : undefined,
  };
}
