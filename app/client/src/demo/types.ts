// A tour script: chapters of steps.
import type { AppDemoHandle, LatLon, MapDemoHandle, MapDemoStatus } from "./registry";

// The demo's entities, picked per dataset by GET /api/demo/cast.
export interface Cast {
  pv?: { premise_number: string; account_number: string; at: LatLon };
  chain?: { account_number: string; customer_number: string; sites: LatLon[] };
  landlord?: { owner_number: string; display_name: string | null; sites: LatLon[] };
}

export interface TourCtx {
  app: AppDemoHandle;
  map: MapDemoHandle;
  cast: Cast;
  // A camera move's duration at the current speed (0 while replaying).
  dur(ms: number): number;
  // Remember a saved group so the tour can remove it at the end.
  savedGroup(id: string): void;
  // Sleeps ms; throws if the tour is paused or closed meanwhile, so a long
  // action stops driving the app once the viewer takes over.
  wait(ms: number): Promise<void>;
  // Values a step leaves for a later one in the same chapter.
  memo: Record<string, unknown>;
}

export type Target =
  | { el: string; scroll?: boolean }
  | { at: (ctx: TourCtx) => LatLon | null };

export interface Step {
  id: string;
  caption: string;
  // The fake cursor glides here and "clicks" before the action.
  cursor?: Target;
  // False: the cursor only points (no click ripple).
  click?: boolean;
  // A drag (box select): the cursor presses at `from` and draws a box to
  // `to`, then the action runs. Takes the place of `cursor`.
  drag?: { from: Target; to: Target };
  // A soft ring around this element while the step shows.
  spot?: string;
  action?: (ctx: TourCtx) => void | Promise<void>;
  // The app has finished reacting. Map motion and drawer loads always have to
  // settle as well.
  doneWhen?: (s: MapDemoStatus, ctx: TourCtx) => boolean;
  // Reading time after doneWhen, before the speed factor. Default from the
  // caption's length.
  dwellMs?: number;
  timeoutMs?: number;
}

export interface Chapter {
  id: string;
  title: string;
  // Cast roles this chapter needs; without them it's skipped.
  needs?: (keyof Cast)[];
  // Puts the app in this chapter's starting state. Resume and chapter jumps
  // run it, then replay the chapter's earlier steps without pauses.
  setup: (ctx: TourCtx) => void | Promise<void>;
  steps: Step[];
}

export interface Tour { id: string; title: string; chapters: Chapter[] }
