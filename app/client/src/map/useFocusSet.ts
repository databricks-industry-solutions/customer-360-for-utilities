// The session's focus group: the cohort's client state, its write to
// /api/focus/set (with the summary and undo that follow), and its mask in the
// territory worker.
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { filterStrings, type FilterState } from "../filters";
import type { FocusSummary } from "../mapTypes";
import type { CohortInfo, TerritoryClient } from "./useTerritory";
import { base64ToBits, type CohortSpec } from "./cohort";
import { toMapCohort, type FocusDef, type FocusSnapshot, type MapCohort } from "./focusTypes";

export function useFocusSet({
  territoryClient, selectionPoly, setSelectionPoly, setSelectedCell, debouncedFiltersRef, complaintThemeRef, lastFocusPolyRef,
}: {
  territoryClient: TerritoryClient | null;
  selectionPoly: [number, number][] | null;
  setSelectionPoly: (p: [number, number][] | null) => void;
  setSelectedCell: (c: string | null) => void;
  // Read when a drawn area is committed (the dots it was drawn over).
  debouncedFiltersRef: MutableRefObject<FilterState>;
  complaintThemeRef: MutableRefObject<string>;
  // The committed outline, so a replayed shape isn't committed twice.
  lastFocusPolyRef: MutableRefObject<[number, number][] | null>;
}) {
  // ── Focus set (cohort) ────────────────────────────────────────────────────
  // A persistent, server-side customer cohort for this browser session. It
  // highlights/dims dots, scopes "Ask the map", and survives pan/zoom. The
  // session key is a stable per-load id (NOT the Genie conversationId — the
  // cohort must exist before the first Genie turn). customer_id is a 19-digit
  // BIGINT (lossy as a JS number), so cohorts are always defined server-side:
  // by the Genie SQL (auto-promote) or by exact account_number strings
  // (box/lasso) — never by ids round-tripped through the client.
  const sessionIdRef = useRef<string>(
    (typeof crypto !== "undefined" && "randomUUID" in crypto)
      ? crypto.randomUUID()
      : `s-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const sessionId = sessionIdRef.current;
  const [focusSummary, setFocusSummary] = useState<FocusSummary | null>(null);
  const focusSummaryRef = useRef(focusSummary);
  focusSummaryRef.current = focusSummary;
  // Which focusVersion the current focusSummary was fetched for. The focus panel
  // count and frameCohort only use focusSummary when this matches focusVersion,
  // so an arriving authoritative summary for an already-superseded version is
  // dropped. -1 = no authoritative summary yet for the current version.
  const [summaryVersion, setSummaryVersion] = useState(-1);
  // One-level undo: the inputs that fully reproduce the last committed cohort,
  // so clearFocus can offer a "Focus cleared · Undo" toast.
  const currentFocusRef = useRef<FocusSnapshot | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<FocusSnapshot | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A short human label for how the current focus group was defined (hex / drawn
  // / attributes / words). Shown as the rail header eyebrow. null = territory.
  const [focusLabel, setFocusLabel] = useState<string | null>(null);
  // Bumped whenever the cohort changes, so the points layer re-fetches its
  // server-computed `in_focus` flags. Bumped on the /set ack (not after
  // computeSummary) so the map/cells/points re-fetches fire immediately, without
  // waiting for the summary query.
  const [focusVersion, setFocusVersion] = useState(0);
  const focusVersionRef = useRef(0);
  // True from the instant a cohort change is REQUESTED (box drawn, hex clicked,
  // filters applied) until its /api/focus/set round-trip resolves. The rail keys
  // its loading state off this so the spinner shows immediately — `focusVersion`
  // only bumps after the set ack, which is after the write lands.
  const [focusPending, setFocusPending] = useState(false);
  const focusActive = !!focusSummary?.active;
  const [mapCohort, setMapCohort] = useState<MapCohort>({ kind: "none" });
  // Bumped per cohort change, so a mask that lands after a newer change is dropped.
  const cohortSeqRef = useRef(0);
  // The latest cohort change the server has acknowledged.
  const ackedSeqRef = useRef(0);
  // The last cohort and load the new-load effect computed a mask for.
  const rebuildTriedRef = useRef<{ snap: FocusSnapshot | null; load: number }>({ snap: null, load: -1 });
  // The latest cohort mask's counts (the ?map_perf=1 probe).
  const lastCohortRef = useRef<CohortInfo | null>(null);
  // The mask lives in one worker (`load`): a replacement worker holds none.
  const localCohortId = focusActive && territoryClient && mapCohort.kind === "local" && mapCohort.load === territoryClient.load
    ? mapCohort.id : null;
  // The layers draw from the territory: no cohort, or the cohort's mask.
  const territoryMap = !!territoryClient && (!focusActive || localCohortId !== null);
  // Otherwise the warehouse routes, once the write has landed (with the
  // territory loaded the previous frame holds meanwhile, as before).
  const serverMapAllowed = !territoryMap && !(territoryClient && (focusPending || mapCohort.kind === "pending"));
  // Which cohort a layer's rows were computed for: "" none, L<id> a territory
  // mask, S<focusVersion> the warehouse focus set.
  const cohortTag = !focusActive ? "" : localCohortId !== null ? `L${localCohortId}` : `S${focusVersion}`;
  // A drawn area the focus set couldn't take, or a failed write (the map's note).
  const [focusNote, setFocusNote] = useState<string | null>(null);
  // Stable ref to the territory totals from the last authoritative summary.
  // Read inside writeFocus to avoid a stale focusSummary closure.
  const territoryRef = useRef({ locations: 0, customers: 0 });
  // Define (replace) this session's cohort from a Genie SQL string, attribute
  // filters, a clicked hex, or an exact set of account_numbers. Stores the
  // returned summary and a label describing how it was chosen.
  // The focus set changed on the server: bump focusVersion (the rail and any
  // warehouse layer read it again) and fetch the authoritative summary.
  const refreshFocus = useCallback(() => {
    focusVersionRef.current += 1;
    const captured = focusVersionRef.current;
    setFocusVersion(captured);
    fetch(`/api/focus/summary?sessionId=${encodeURIComponent(sessionId)}`)
      .then((r) => r.json())
      .then((s: FocusSummary & { error?: string }) => {
        // Drop if a newer selection already superseded this one.
        if (focusVersionRef.current !== captured) return;
        if (!s.error) {
          territoryRef.current = { locations: s.territoryLocations, customers: s.territoryCustomers };
          // Reflect the authoritative summary even when it's empty
          // (active:false → the cohort resolved to zero members, so we fall
          // back to territory) rather than leaving a stale provisional count.
          setFocusSummary(s);
        }
        // ALWAYS advance summaryVersion — even for an empty cohort or a
        // summary error. The hex-tier reveal gate (cohortRevealReady) keys on
        // summaryVersion === focusVersion; if we skipped it for an empty/failed
        // summary the choropleth would stay blanked and "Updating…" would spin
        // forever.
        setSummaryVersion(captured);
      })
      .catch((e) => {
        console.error("[focus/summary]", e instanceof Error ? e.message : e);
        // Don't strand the reveal gate if the summary fetch itself fails.
        if (focusVersionRef.current === captured) setSummaryVersion(captured);
      });
  }, [sessionId]);

  // The focus set as last written can lag the client: a write superseded
  // while it ran may commit after the newer change. Every acknowledged write
  // or clear reports here, by the cohort change (seq) it carried; when one
  // lands out of order, the current state is sent again, until the last
  // acknowledgement is the current state's.
  const focusAcks = useMemo(() => {
    let late = false;
    const reconcile = () => {
      const at = cohortSeqRef.current;
      const now = currentFocusRef.current;
      fetch(now ? "/api/focus/set" : "/api/focus/clear", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(now ? { sessionId, ...now.def } : { sessionId }),
      })
        .then((r) => { if (r.ok) onAck(at, true); })
        .catch((err) => console.error("[focus] reconcile", err instanceof Error ? err.message : err));
    };
    // resent: the ack of a reconcile, after which anything read while the
    // stale cohort was stored is read again.
    const onAck = (at: number, resent = false) => {
      if (at === cohortSeqRef.current) {
        ackedSeqRef.current = at;
        if (late) { late = false; reconcile(); }
        else if (resent && currentFocusRef.current) refreshFocus();
      } else if (ackedSeqRef.current === cohortSeqRef.current) {
        reconcile(); // the current state already landed, and this landed after it
      } else {
        late = true; // the current state's ack will send it again
      }
    };
    return { onAck };
  }, [sessionId, refreshFocus]);

  const writeFocus = useCallback(
    async (
      def: FocusDef,
      label: string,
      // Optional client-side approximate count (premises). When provided, a
      // provisional focusSummary is set immediately so focusActive becomes true
      // and the map/cells/points re-fetches fire before /set even returns.
      // The authoritative summary (from /api/focus/summary) replaces it later.
      provisionalLocations?: number,
      // The cohort as a territory mask, when the client can compute it.
      local?: CohortSpec,
      // The drawn outline, when the caller sets it in the same change (a
      // loaded group); otherwise the committed selection's.
      poly?: [number, number][] | null,
    ) => {
      // Snapshot this cohort for one-level undo. selectedCell is derived
      // from def.hex (caller already knows it); selectionPoly is read from
      // closure — in the hexes/box path this effect runs after render so it's
      // current; in the hex-click path selectionPoly is already null (the caller
      // clears it synchronously before calling writeFocus, but since state
      // updates are batched we can't read the new value here — we use null
      // directly for hex clicks because def.hex is present).
      // The cohort this one replaces, and its summary: shown again if the
      // server refuses this one (it still holds the previous).
      const previous = currentFocusRef.current;
      const previousSummary = focusSummaryRef.current;
      const client = territoryClient;
      const snapshot: FocusSnapshot = {
        def,
        local,
        // Bits come only from an undo, which checked they index this build.
        localVersion: def.rows ? def.source_version : local?.kind === "bits" ? client?.version : undefined,
        label,
        provisional: provisionalLocations,
        selectedCell: def.hex?.cellId ?? null,
        selectionPoly: poly !== undefined ? poly : def.hex ? null : selectionPoly,
        drawnOver: def.rows
          ? { filters: filterStrings(debouncedFiltersRef.current), complaintTheme: complaintThemeRef.current || undefined }
          : undefined,
      };
      currentFocusRef.current = snapshot;
      // Invalidate any pending undo toast — a new cohort supersedes it.
      setUndoSnapshot(null);
      if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }

      setFocusLabel(label);
      setFocusPending(true);
      setFocusNote(null);
      const seq = ++cohortSeqRef.current;
      // Current: the latest change, or a cohort shown again after a refusal
      // while this write still ran (its ack then completes it).
      const current = () => seq === cohortSeqRef.current || currentFocusRef.current === snapshot;
      let refused = false;
      let failNote = "Couldn't set that focus group. Try again.";

      // The write starts now; the territory mask (a few ms in the worker, or
      // longer if it's busy) is computed meanwhile, and the map draws from it
      // while /focus/set runs. A sql cohort asks for its rows of our build.
      const setRequest = fetch("/api/focus/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, ...def, ...(def.sql && client ? { territoryVersion: client.version } : {}) }),
      });
      setRequest.catch(() => {}); // awaited below

      const provisionalSummary = (locations: number, customers: number): FocusSummary => ({
        active: true,
        cohortLocations: locations,
        cohortCustomers: customers,
        territoryLocations: territoryRef.current.locations,
        territoryCustomers: territoryRef.current.customers,
        extent: null,
        grain: null,
        subjectKey: null,
      });
      // focusActive flips now when the caller knows a count (a hex click
      // checks it); the mask's exact counts replace it a moment later.
      if (provisionalLocations !== undefined) setFocusSummary(provisionalSummary(provisionalLocations, provisionalLocations));

      let info: CohortInfo | null = null;
      if (local && client) {
        setMapCohort({ kind: "pending" });
        info = await client.setCohort(local).catch((e) => {
          console.error("[territory] cohort", e instanceof Error ? e.message : e);
          return null;
        });
        if (current()) {
          lastCohortRef.current = info;
          setMapCohort(toMapCohort(info, client));
        }
      } else {
        // A sql cohort's rows come back with the ack.
        setMapCohort(client && def.sql ? { kind: "pending" } : { kind: "server" });
      }

      // For client-known selections (box/lasso over dots, hex click, a
      // territory mask), make focusActive true immediately so the map starts
      // recoloring without waiting for the /set round-trip. The provisional
      // summary has no extent (can't frame yet); summaryVersion stays behind
      // focusVersion until the authoritative summary lands, so the focus panel
      // count stays provisional.
      const provisional = info && info.locations > 0
        ? { locations: info.locations, customers: info.customers }
        : provisionalLocations !== undefined ? { locations: provisionalLocations, customers: provisionalLocations } : null;
      if (provisional && current()) setFocusSummary(provisionalSummary(provisional.locations, provisional.customers));

      try {
        const resp = await setRequest;
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data.error) {
          if (resp.status === 409) client?.versionChanged();
          // These are answered before the write: the previous cohort stands.
          refused = [400, 409, 413, 503].includes(resp.status);
          failNote = data.reason === "sql_unsigned"
            ? "Ask that question again in Ask the Map to focus on it (a saved group then needs saving again)."
            : data.reason === "sql_too_long"
            ? "That answer's query is too long to become a focus group. Try a narrower question."
            : data.reason === "sql_unsupported"
            ? "That answer can't become a focus group: its query reads outside this dataset. Try rephrasing the question."
            : resp.status === 413 ? "This area is too detailed to save as a focus group. Draw a simpler shape."
            : resp.status === 409 ? "The map data just changed. Draw the area again in a moment."
            : "Couldn't set that focus group. Try again.";
          throw new Error(data.error || data.reason || `Request failed (${resp.status})`);
        }
        focusAcks.onAck(seq);
        if (!current()) return; // superseded while it ran (focusAcks reconciles)
        if (def.sql && client) {
          // Show the cohort from the territory when its rows came back for
          // our build; otherwise from the warehouse routes.
          let back: CohortInfo | null = null;
          if (typeof data.rows === "string" && data.source_version === client.version) {
            const bits = base64ToBits(data.rows);
            back = await client.setCohort({ kind: "bits", bits }).catch((e) => {
              console.error("[territory] cohort rows", e instanceof Error ? e.message : e);
              return null;
            });
            if (!current()) return;
            lastCohortRef.current = back;
            // So it can be shown again from the territory (a refusal, a new worker).
            if (back) { snapshot.local = { kind: "bits", bits }; snapshot.localVersion = client.version; }
          }
          setMapCohort(toMapCohort(back, client));
        }

        // Bump focusVersion on the write ack (not after computeSummary), so
        // map/cells/points re-fetches fire immediately, and fetch the summary.
        refreshFocus();
        // Set focusActive for non-optimistic paths (sql/filters cohorts) where
        // we don't have a provisional summary yet.
        if (!provisional) {
          setFocusSummary({ active: true, cohortLocations: 0, cohortCustomers: 0,
            territoryLocations: territoryRef.current.locations,
            territoryCustomers: territoryRef.current.customers,
            extent: null, grain: null, subjectKey: null });
        }
        setFocusPending(false);
      } catch (e) {
        console.error("[focus/set]", e instanceof Error ? e.message : e);
        if (!current()) {
          // Not refused: it may still have been written, after the newer change.
          if (!refused) focusAcks.onAck(seq);
          return;
        }
        setFocusPending(false);
        setFocusNote(failNote);
        if (refused) {
          // Nothing was written: the server still holds the previous cohort
          // (or none). Show it again as it was — its shape, label, summary and
          // mask — without writing it again.
          currentFocusRef.current = previous;
          focusAcks.onAck(seq); // the server holds the current state (previous)
          setFocusLabel(previous?.label ?? null);
          setFocusSummary(previous ? previousSummary : null);
          lastFocusPolyRef.current = previous?.selectionPoly ?? null;
          setSelectionPoly(previous?.selectionPoly ?? null);
          setSelectedCell(previous?.selectedCell ?? null);
          const usable = previous?.local && client && (!previous.localVersion || previous.localVersion === client.version);
          if (!previous || !usable) {
            if (client) client.setCohort(null).catch(() => {});
            setMapCohort(previous ? { kind: "server" } : { kind: "none" });
            return;
          }
          const back = await client.setCohort(previous.local!).catch(() => null);
          if (!current()) return;
          lastCohortRef.current = back;
          setMapCohort(toMapCohort(back, client));
          return;
        }
        // The write may or may not have landed: clear both sides, so the map,
        // the rail, Genie and the focus set agree.
        currentFocusRef.current = null;
        setFocusSummary(null);
        setFocusLabel(null);
        setMapCohort({ kind: "none" });
        if (client) client.setCohort(null).catch(() => {});
        focusVersionRef.current += 1;
        setFocusVersion(focusVersionRef.current);
        setSummaryVersion(-1);
        fetch("/api/focus/clear", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId }) })
          .then((r) => { if (r.ok) focusAcks.onAck(seq); })
          .catch((err) => console.error("[focus/clear]", err instanceof Error ? err.message : err));
      }
    },
    // selectionPoly is included so the hexes/box snapshot captures the correct
    // poly at the time the box-commit useEffect runs (after render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionId, selectionPoly, territoryClient, focusAcks, refreshFocus],
  );

  // quiet: no undo toast (the demo tour resetting the map).
  const clearFocus = useCallback(async (opts?: { quiet?: boolean }) => {
    // Stash the current cohort before wiping it so the undo toast can replay it.
    if (currentFocusRef.current && opts?.quiet !== true) {
      const snap = currentFocusRef.current;
      setUndoSnapshot(snap);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      undoTimerRef.current = setTimeout(() => {
        setUndoSnapshot(null);
        undoTimerRef.current = null;
      }, 7000);
    }
    currentFocusRef.current = null;
    const clearSeq = ++cohortSeqRef.current;
    setMapCohort({ kind: "none" });
    setFocusNote(null);
    territoryClient?.setCohort(null).catch(() => {});
    setFocusPending(true);
    setFocusSummary(null);
    setFocusLabel(null);
    focusVersionRef.current += 1;
    setFocusVersion(focusVersionRef.current);
    setSummaryVersion(-1);
    try {
      const r = await fetch("/api/focus/clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId }),
      });
      if (r.ok) focusAcks.onAck(clearSeq);
    } catch (e) {
      console.error("[focus/clear]", e instanceof Error ? e.message : e);
    } finally {
      setFocusPending(false);
    }
  }, [sessionId, territoryClient, focusAcks]);

  // A new territory load (a new build, a replacement worker, or a territory
  // that loaded after the cohort was chosen): the mask is computed again in
  // it. Cells and attributes apply to any build; rows and bits only to the
  // build they index, so on another one those cohorts stay on the warehouse
  // routes.
  useEffect(() => {
    const client = territoryClient;
    const snap = currentFocusRef.current;
    if (!client || !focusActive || !snap?.local) return;
    if (mapCohort.kind === "pending" || (mapCohort.kind === "local" && mapCohort.load === client.load)) return;
    if (snap.localVersion && snap.localVersion !== client.version) return;
    // Once per cohort and load: a spec that fails stays on the warehouse routes.
    if (rebuildTriedRef.current.snap === snap && rebuildTriedRef.current.load === client.load) return;
    rebuildTriedRef.current = { snap, load: client.load };
    const seq = cohortSeqRef.current;
    client.setCohort(snap.local)
      .then((info) => { if (seq === cohortSeqRef.current && currentFocusRef.current === snap) { lastCohortRef.current = info; setMapCohort(toMapCohort(info, client)); } })
      .catch((e) => console.error("[territory] cohort on the new build", e instanceof Error ? e.message : e));
  }, [territoryClient, focusActive, mapCohort]);

  // One-level undo: replay the snapshot captured at the last writeFocus call.
  const restoreFocus = useCallback(() => {
    const s = undoSnapshot;
    if (!s) return;
    if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
    setUndoSnapshot(null);
    // A drawn area's rows index the build it was drawn on.
    const stale = !!s.def.rows && !!territoryClient && s.def.source_version !== territoryClient.version;
    if (stale) { setFocusNote("The map data changed since; draw the area again."); return; }
    // A sql cohort's rows of another build: rewrite it, and its rows come back.
    const local = s.local?.kind === "bits" && s.localVersion !== territoryClient?.version ? undefined : s.local;
    // The replayed shape is already this cohort: the box-commit effect skips it.
    lastFocusPolyRef.current = s.selectionPoly;
    setSelectionPoly(s.selectionPoly);
    setSelectedCell(s.selectedCell);
    writeFocus(s.def, s.label, s.provisional, local, s.selectionPoly);
    if (currentFocusRef.current) currentFocusRef.current.drawnOver = s.drawnOver;
  }, [undoSnapshot, writeFocus, territoryClient]);

  return {
    sessionId,
    focusSummary,
    summaryVersion,
    currentFocusRef,
    undoSnapshot,
    focusLabel,
    focusVersion,
    focusPending,
    focusActive,
    lastCohortRef,
    localCohortId,
    territoryMap,
    serverMapAllowed,
    cohortTag,
    focusNote,
    setFocusNote,
    writeFocus,
    clearFocus,
    restoreFocus,
  };
}
