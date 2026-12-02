// How a focus group (the session's cohort) is defined and replayed.
import type { CohortInfo, TerritoryClient } from "./useTerritory";
import type { CohortSpec } from "./cohort";
import type { DrawnOver } from "./savedGroups";

// Cohort definer passed to writeFocus — mirrors the server's accepted body shapes.
// grain is sent for hex/hexes commits to drive the grain-following spread.
export type FocusDef = {
  sql?: string;
  // The server's signature for `sql`, from the Genie answer (server/cohortSig.ts).
  sqlSig?: string;
  filters?: { customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string };
  hex?: { cellId: string; resolution: number };
  hexes?: string[];
  hexRes?: number;
  premiseNumbers?: string[];
  accountNumbers?: string[];
  // Territory rows (a base64 bitset) of build source_version: a box or lasso
  // over territory dots.
  rows?: string;
  source_version?: string;
  grain?: string;
};

// What the map draws a committed cohort from:
// - none: no cohort;
// - pending: waiting for its territory mask (a sql cohort's rows come back
//   with the /focus/set ack); the previous frame holds;
// - local: the territory worker's cohort `id`, a mask in that worker's load
//   (`load`, TerritoryClient.load);
// - server: the warehouse routes join app_focus_set (no territory, another
//   build, or a cohort the territory can't hold).
export type MapCohort =
  | { kind: "none" }
  | { kind: "pending" }
  | { kind: "local"; id: number; load: number }
  | { kind: "server" };
// The worker's answer as a MapCohort: its mask, or (it failed) the warehouse.
export const toMapCohort = (info: CohortInfo | null, client: TerritoryClient): MapCohort =>
  info ? { kind: "local", id: info.id, load: client.load } : { kind: "server" };

// One-level undo snapshot captured at each writeFocus call so clearFocus can
// offer a "Focus cleared · Undo" toast that replays the last cohort.
export type FocusSnapshot = {
  def: FocusDef;
  // The same cohort as a territory mask, when the client can compute it, and
  // the build its rows index (rows and bits masks only).
  local?: CohortSpec;
  localVersion?: string;
  label: string;
  provisional?: number;
  selectionPoly: [number, number][] | null;
  selectedCell: string | null;
  // A drawn area's attribute filters and complaint theme (the dots it was
  // drawn over), so it can be saved and drawn again over the same dots.
  drawnOver?: DrawnOver;
};
