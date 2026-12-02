import type { DotSet } from "./dots";
import type { CohortInfo } from "./useTerritory";

// Opt-in browser probe for the map's repaint budget (?map_perf=1, read by
// tests/e2e/territory.spec.ts): the time of each camera settle / filter
// change ("cause") and of the first frame after each layer-data commit.
export const MAP_PERF = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("map_perf");
export type MapPerfProbe = {
  map: unknown;
  causes: { t: number; kind: string }[];
  renders: { t: number; cells: number; dots: number }[];
  toggleIssueFlag: (flag: string) => void;
  dots: () => DotSet;
  // The worker's latest cohort (its id, build and counts), or null.
  cohort: () => CohortInfo | null;
};
export const mapPerf = (): MapPerfProbe | undefined => (MAP_PERF ? (window as any).__c360MapPerf : undefined);
