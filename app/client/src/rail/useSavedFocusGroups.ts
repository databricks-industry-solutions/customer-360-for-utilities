// Saved focus groups. A group is the definer that built its cohort,
// run again on load (so its members are the current ones); a drawn area is
// its outline, drawn again over the current territory's dots.
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { saveFocusGroup, useAppState, type SavedFocusGroup } from "../appState";
import type { FocusSummary } from "../mapTypes";
import { boundsOf, definitionFor, rowsInShape, statsFromAnalytics, stringsToTerritoryFilters } from "../map/savedGroups";
import { bitsToBase64, cohortSpreads, rowsToBits, type CohortSpec } from "../map/cohort";
import type { DotSet } from "../map/dots";
import type { FocusSnapshot } from "../map/focusTypes";
import type { TerritoryClient } from "../map/useTerritory";
import type { useFocusSet } from "../map/useFocusSet";
import type { GroupAnalytics } from "./useGroupAnalytics";

type FocusSet = ReturnType<typeof useFocusSet>;

export function useSavedFocusGroups({
  territoryClient, writeFocus, currentFocusRef, lastFocusPolyRef, focusActive, focusPending, focusVersion, summaryVersion, focusLabel, focusSummary, groupData, groupDataCurrent, setDrillSubject, setSelectionPoly, setDrawPts, setSelectedCell, setFocusPanelOpen, loadGroup,
}: {
  territoryClient: TerritoryClient | null;
  writeFocus: FocusSet["writeFocus"];
  currentFocusRef: FocusSet["currentFocusRef"];
  lastFocusPolyRef: MutableRefObject<[number, number][] | null>;
  focusActive: boolean;
  focusPending: boolean;
  focusVersion: number;
  summaryVersion: number;
  focusLabel: string | null;
  focusSummary: FocusSummary | null;
  groupData: GroupAnalytics | null;
  // groupData is the current cohort's.
  groupDataCurrent: boolean;
  setDrillSubject: (s: null) => void;
  setSelectionPoly: (p: [number, number][] | null) => void;
  setDrawPts: (p: [number, number][]) => void;
  setSelectedCell: (c: string | null) => void;
  setFocusPanelOpen: (open: boolean) => void;
  // A load request from the My Focus Groups page.
  loadGroup: { group: SavedFocusGroup; ts: number } | null | undefined;
}) {
  const { available: savedStateAvailable, focusGroups } = useAppState();
  // The group the active cohort was loaded from (while it is still the active one).
  const [loadedGroup, setLoadedGroup] = useState<{ snap: FocusSnapshot; group: SavedFocusGroup } | null>(null);
  const activeLoadedGroup = loadedGroup && loadedGroup.snap === currentFocusRef.current ? loadedGroup.group : null;
  const [groupNote, setGroupNote] = useState<string | null>(null);
  const loadFocusGroup = useCallback(async (g: SavedFocusGroup): Promise<boolean> => {
    const d = g.definition;
    const client = territoryClient;
    setGroupNote(null);
    if (d.kind === "shape") {
      if (!client) { setGroupNote("Drawn focus groups load once the map has finished loading. Try again in a moment."); return false; }
      let rowsIn: Uint32Array;
      try {
        const out = await client.query<DotSet>("saved-group", "dots", {
          bounds: boundsOf(d.polygon), resolution: 9, filters: stringsToTerritoryFilters(d.filters),
          complaintTheme: d.complaintTheme,
        });
        if (out.superseded) return false;
        if (out.version !== client.version) { setGroupNote("The map data just changed. Try again in a moment."); return false; }
        rowsIn = rowsInShape(out.result, d.polygon);
      } catch (e) {
        console.error("[saved group] shape", e instanceof Error ? e.message : e);
        setGroupNote("Couldn't load that focus group. Try again.");
        return false;
      }
      if (rowsIn.length === 0) { setGroupNote(`No premises are inside "${g.name}" any more.`); return false; }
      setDrillSubject(null);
      // The outline is this cohort already: the box-commit effect skips it.
      lastFocusPolyRef.current = d.polygon;
      setSelectionPoly(d.polygon);
      setDrawPts([]);
      setSelectedCell(null);
      writeFocus(
        { rows: bitsToBase64(rowsToBits(rowsIn, client.rows)), source_version: client.version, grain: d.grain ?? undefined },
        g.name, undefined, { kind: "rows", rows: rowsIn, spread: cohortSpreads("rows", d.grain) }, d.polygon,
      );
      // Saved again, it keeps what it was drawn over.
      if (currentFocusRef.current) currentFocusRef.current.drawnOver = { filters: d.filters, complaintTheme: d.complaintTheme };
    } else {
      setDrillSubject(null);
      lastFocusPolyRef.current = null;
      setSelectionPoly(null);
      setDrawPts([]);
      if (d.kind === "sql") {
        setSelectedCell(null);
        writeFocus({ sql: d.sql, sqlSig: d.sqlSig }, g.name, undefined, undefined, null);
      } else if (d.kind === "filters") {
        setSelectedCell(null);
        writeFocus({ filters: d.filters }, g.name, undefined, { kind: "filters", filters: stringsToTerritoryFilters(d.filters) }, null);
      } else {
        const local: CohortSpec = { kind: "hexes", resolution: d.resolution, cells: d.cells, spread: cohortSpreads("hexes", d.grain) };
        const grainField = d.grain ?? undefined;
        if (d.cells.length === 1) {
          setSelectedCell(d.cells[0]);
          writeFocus({ hex: { cellId: d.cells[0], resolution: d.resolution }, grain: grainField }, g.name, undefined, local, null);
        } else {
          setSelectedCell(null);
          writeFocus({ hexes: d.cells, hexRes: d.resolution, grain: grainField }, g.name, undefined, local, null);
        }
      }
    }
    if (currentFocusRef.current) setLoadedGroup({ snap: currentFocusRef.current, group: g });
    return true;
  }, [territoryClient, writeFocus]);
  // Where the save form is open: the focus panel or the top bar's Save button.
  const [savingGroup, setSavingGroupAt] = useState<false | "panel" | "bar">(false);
  const setSavingGroup = (open: boolean) => setSavingGroupAt(open ? "panel" : false);
  // Saveable once the authoritative count is in (saved with the group). The
  // snapshot changes with focusVersion / focusLabel, so this isn't per render.
  const currentSaveable = useMemo(() => {
    const snap = currentFocusRef.current;
    return !!snap && definitionFor(snap.def, snap.selectionPoly, snap.drawnOver) !== null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusVersion, focusLabel, focusPending]);
  const canSaveGroup = focusActive && !focusPending && summaryVersion === focusVersion
    && (focusSummary?.cohortLocations ?? 0) > 0 && currentSaveable;
  // A different cohort closes an open save form.
  useEffect(() => { setSavingGroup(false); }, [focusVersion]);
  // Saves the current cohort; the new group's id, or the error to show.
  const saveCurrentGroupAs = useCallback(async (name: string): Promise<{ groupId: string | null } | { error: string }> => {
    const snap = currentFocusRef.current;
    const definition = snap ? definitionFor(snap.def, snap.selectionPoly, snap.drawnOver) : null;
    if (!snap || !definition || !focusSummary) return { error: "This focus group can't be saved." };
    // The panel's figures, only when they're this cohort's.
    const stats = groupData && groupDataCurrent ? statsFromAnalytics(groupData) : null;
    const out = await saveFocusGroup(name, definition, { locations: focusSummary.cohortLocations, customers: focusSummary.cohortCustomers, stats });
    if (!out.ok) return { error: out.error };
    setSavingGroupAt(false);
    return { groupId: out.groupId ?? null };
  }, [focusSummary, groupData, groupDataCurrent]);
  const saveCurrentGroup = useCallback(async (name: string): Promise<string | null> => {
    const out = await saveCurrentGroupAs(name);
    return "error" in out ? out.error : null;
  }, [saveCurrentGroupAs]);
  // A load request from the My Focus Groups page. A failure opens the focus
  // panel, where its note shows.
  const loadGroupTs = useRef(0);
  useEffect(() => {
    if (!loadGroup || loadGroup.ts === loadGroupTs.current) return;
    // A drawn area needs the territory; this runs again when it arrives.
    if (loadGroup.group.definition.kind === "shape" && !territoryClient) return;
    loadGroupTs.current = loadGroup.ts;
    void loadFocusGroup(loadGroup.group).then((ok) => { if (!ok) setFocusPanelOpen(true); });
  }, [loadGroup, loadFocusGroup, territoryClient]);

  return { savedStateAvailable, focusGroups, activeLoadedGroup, groupNote, loadFocusGroup, savingGroup, setSavingGroupAt, setSavingGroup, currentSaveable, canSaveGroup, saveCurrentGroup, saveCurrentGroupAs };
}
