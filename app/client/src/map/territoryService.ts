// The territory worker's logic, apart from
// the Worker global so it can be unit-tested: it holds the territory and
// answers aggregate and dots requests.
//
// Latest wins, per channel: requests are queued and answered on the next
// turn, so when the camera moves again before the worker gets to a request,
// the older one is answered "superseded" without being computed (as
// useViewportFetch aborts a stale fetch today).
//
// Every result names the territory version it was computed on (dots are row
// indexes into that version). A load supersedes every pending query and
// clears the cohort, whose mask indexes the old version's rows.
//
// The cohort: `cohort` computes a mask from a spec (cohort.ts),
// keeps it under the request's id and answers its counts. Queries name the
// cohort id they want; one naming any other id (an older cohort, or one a
// reload cleared) is answered superseded, never with an unfiltered answer.
import {
  type MapQuery, type ProgramRef, type Territory,
  activeOutageCells, cells, prepareTerritory, programCells,
} from "./aggregate";
import { dotTransferables, territoryDots, territoryOutagePoints } from "./dots";
import { type CohortSpec, cohortCounts, cohortMask } from "./cohort";

// dots: a DotSet (dots.ts; `program` adds adoption flags). outagePoints: the
// live layer's still-out dots. positions: lon/lat of `rows` (a Float64Array).
export type QueryKind = "cells" | "programCells" | "activeOutageCells" | "dots" | "outagePoints" | "positions";

// The cohort is sent once and referenced by id, not re-sent per camera move.
export type WireQuery = Omit<MapQuery, "cohort"> & { cohort?: number };

export type Request =
  | { type: "load"; buffer: ArrayBuffer }
  // spec null clears the cohort.
  | { type: "cohort"; id: number; spec: CohortSpec | null }
  | { type: "query"; channel: string; id: number; kind: QueryKind; query: WireQuery; program?: ProgramRef; rows?: number[] };

export type Reply =
  | { type: "loaded"; version: string; rows: number; ms: number }
  | { type: "result"; channel: string; id: number; kind: QueryKind; version: string; result: unknown; ms: number }
  | { type: "cohort"; id: number; version: string; locations: number; customers: number; ms: number }
  | { type: "superseded"; channel?: string; id: number }
  | { type: "error"; channel?: string; id?: number; error: string };

export class TerritoryService {
  private territory: Territory | null = null;
  private cohort: { id: number; mask: Uint8Array } | null = null;
  private pending = new Map<string, Extract<Request, { type: "query" }>>();
  private scheduled = false;

  constructor(
    private readonly post: (r: Reply, transfer?: Transferable[]) => void,
    // Runs fn after messages already queued (the worker uses setTimeout 0).
    private readonly later: (fn: () => void) => void = (fn) => setTimeout(fn, 0),
    private readonly now: () => number = () => performance.now(),
  ) {}

  handle(msg: Request): void {
    if (msg.type === "load") {
      const t0 = this.now();
      for (const m of this.pending.values()) this.post({ type: "superseded", channel: m.channel, id: m.id });
      this.pending.clear();
      this.cohort = null;
      try {
        this.territory = prepareTerritory(msg.buffer);
        this.post({ type: "loaded", version: this.territory.version, rows: this.territory.rows, ms: this.now() - t0 });
      } catch (e) {
        this.post({ type: "error", error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (msg.type === "cohort") {
      // Ordered with the queries: those already queued, or posted after this,
      // see this cohort.
      this.cohort = null;
      const t = this.territory;
      if (msg.spec === null) { this.post({ type: "cohort", id: msg.id, version: t?.version ?? "", locations: 0, customers: 0, ms: 0 }); return; }
      if (!t) { this.post({ type: "error", id: msg.id, error: "territory not loaded" }); return; }
      const t0 = this.now();
      try {
        const mask = cohortMask(t, msg.spec);
        this.cohort = { id: msg.id, mask };
        this.post({ type: "cohort", id: msg.id, version: t.version, ...cohortCounts(t, mask), ms: this.now() - t0 });
      } catch (e) {
        this.post({ type: "error", id: msg.id, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    const prev = this.pending.get(msg.channel);
    if (prev) this.post({ type: "superseded", channel: prev.channel, id: prev.id });
    this.pending.set(msg.channel, msg);
    if (!this.scheduled) {
      this.scheduled = true;
      this.later(() => this.drain());
    }
  }

  private drain(): void {
    this.scheduled = false;
    const work = [...this.pending.values()];
    this.pending.clear();
    for (const m of work) this.answer(m);
  }

  private answer(m: Extract<Request, { type: "query" }>): void {
    const t = this.territory;
    if (!t) { this.post({ type: "error", channel: m.channel, id: m.id, error: "territory not loaded" }); return; }
    const t0 = this.now();
    try {
      const { cohort, ...rest } = m.query;
      if (cohort !== undefined && this.cohort?.id !== cohort) {
        this.post({ type: "superseded", channel: m.channel, id: m.id });
        return;
      }
      const q: MapQuery = { ...rest, cohort: cohort !== undefined ? this.cohort!.mask : null };
      let result: unknown;
      const transfer: Transferable[] = [];
      switch (m.kind) {
        case "cells": result = cells(t, q); break;
        case "programCells":
          if (!m.program) throw new Error("programCells needs a program");
          result = programCells(t, q, m.program);
          break;
        case "activeOutageCells": result = activeOutageCells(t, q); break;
        case "dots": {
          const d = territoryDots(t, q, m.program ?? null);
          transfer.push(...dotTransferables(d));
          result = d;
          break;
        }
        case "outagePoints": result = territoryOutagePoints(t, q); break;
        case "positions": {
          const rows = m.rows ?? [];
          const out = new Float64Array(2 * rows.length).fill(NaN);
          rows.forEach((r, k) => {
            if (Number.isInteger(r) && r >= 0 && r < t.rows) { out[2 * k] = t.lon[r]; out[2 * k + 1] = t.lat[r]; }
          });
          transfer.push(out.buffer);
          result = out;
          break;
        }
      }
      this.post({ type: "result", channel: m.channel, id: m.id, kind: m.kind, version: t.version, result, ms: this.now() - t0 }, transfer);
    } catch (e) {
      this.post({ type: "error", channel: m.channel, id: m.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
}
