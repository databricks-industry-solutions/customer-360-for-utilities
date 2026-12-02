// The bar above the map: the scope (focus group or whole territory) and its
// count, the grain selector, and the focus-group actions.
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { fmtNum } from "../format";
import { formatUnitCount } from "../units";
import type { Grain } from "../subject";
import type { LayerSpec } from "../mapConstants";
import type { FocusSummary } from "../mapTypes";
import { emptyFilterState, type FilterState } from "../filters";
import { unusedGroupName, type SavedFocusGroup } from "../appState";
import { SaveGroupForm, saveGroupTitle } from "../rail/SavedFocusGroups";
import type { GroupAnalytics } from "../rail/useGroupAnalytics";

export function ExplorerContextBar({
  scope, focusActive, focusSummary, focusLabel, groupData, groupLoading, grain, setGrain, layer, preSnapGrainRef, nActiveFilters, filterSummary, setFilters, frameTerritory, frameCohort, clearFocusGroup, savedStateAvailable, savingGroup, setSavingGroupAt, canSaveGroup, currentSaveable, activeLoadedGroup, focusGroups, saveCurrentGroup, focusPanelOpen, setFocusPanelOpen,
}: {
  scope: { label: string; kind: "viewport" | "selection" };
  focusActive: boolean;
  focusSummary: FocusSummary | null;
  focusLabel: string | null;
  groupData: GroupAnalytics | null;
  groupLoading: boolean;
  grain: Grain;
  setGrain: Dispatch<SetStateAction<Grain>>;
  layer: LayerSpec;
  // The grain to restore on leaving a customer-only layer.
  preSnapGrainRef: MutableRefObject<'premise' | 'customer' | null>;
  nActiveFilters: number;
  filterSummary: string;
  setFilters: Dispatch<SetStateAction<FilterState>>;
  frameTerritory: () => void;
  frameCohort: () => void;
  clearFocusGroup: () => void;
  savedStateAvailable: boolean;
  savingGroup: false | "panel" | "bar";
  setSavingGroupAt: (v: false | "panel" | "bar") => void;
  canSaveGroup: boolean;
  currentSaveable: boolean;
  activeLoadedGroup: SavedFocusGroup | null;
  focusGroups: SavedFocusGroup[];
  saveCurrentGroup: (name: string) => Promise<string | null>;
  focusPanelOpen: boolean;
  setFocusPanelOpen: Dispatch<SetStateAction<boolean>>;
}) {
  return (
    <div className="explorer-context-bar">
      <div className="context-scope">
        <span className={`context-dot ${scope.kind}`} />
        {focusActive ? (
          <>
            {/* The scope label IS the focus-group identity; the count shows
                once here (deduped from the launcher button) and in lockstep
                with the rail header. */}
            <span className="context-scope-label"><strong>{scope.label}</strong></span>
            {groupData && (
              <span className={`context-count${groupLoading ? " is-refreshing" : ""}`}>
                {formatUnitCount(
                  fmtNum(grain === "customer" ? (groupData.distinctCustomers ?? groupData.total ?? 0) : (groupData.total ?? 0)),
                  grain === "customer" ? (groupData.distinctCustomers ?? groupData.total ?? 0) : (groupData.total ?? 0),
                  grain === "customer" ? "customer" : "premise",
                )}
              </span>
            )}
          </>
        ) : (
          <span className="context-scope-label"><strong>Service territory</strong></span>
        )}
      </div>
      {/* Master grain selector — drives the headline count, dot selection
          semantics, and the default inspector that opens on a dot click. */}
      <div className="grain-selector" data-tour="grain" title="Choose the entity your clicks and counts refer to">
        <span className="map-select-label">View by</span>
        {(["customer", "premise"] as const).map((g) => {
          const grainSupported = (layer.supportedGrains ?? ['premise', 'customer']).includes(g);
          return (
            <button
              key={g}
              type="button"
              className={`map-select-btn ${grain === g ? "active" : ""} ${!grainSupported ? "disabled" : ""}`}
              aria-disabled={!grainSupported}
              title={!grainSupported ? "This layer's metric is customer-level — grain locked to Customer" : undefined}
              onClick={() => {
                if (!grainSupported) return;
                preSnapGrainRef.current = null;
                setGrain(g);
              }}
            >
              {g === "customer" ? "Customer" : "Premise"}
            </button>
          );
        })}
      </div>
      <div className="context-actions">
        {/* Attribute filters are a live view-slice independent of the focus
            cohort (nActiveFilters can be > 0 with no focus group active) —
            surface them here so the narrowing is never invisible at the top
            level. Clicking ✕ resets filters only; the cohort (if any) is
            untouched. */}
        {nActiveFilters > 0 && (
          <button
            type="button"
            className="context-btn"
            onClick={() => setFilters(emptyFilterState())}
            title={`Map is sliced by: ${filterSummary}. Click to clear.`}
          >
            ⧩ {nActiveFilters} attribute{nActiveFilters > 1 ? "s" : ""} ✕
          </button>
        )}
        <button
          type="button"
          className="context-btn"
          onClick={frameTerritory}
          title="Zoom the map to fit the entire service territory"
        >
          ⤢ Frame territory
        </button>
        {focusActive && (
          <button
            type="button"
            className="context-btn"
            onClick={frameCohort}
            disabled={!focusSummary?.extent}
            title="Zoom the map to fit the focus group"
          >
            ⤢ Frame focus
          </button>
        )}
        {focusActive && (
          <button
            type="button"
            className="context-btn"
            onClick={clearFocusGroup}
            title="Clear the focus group — metrics return to the whole territory"
          >
            ✕ Clear focus
          </button>
        )}
        {focusActive && savedStateAvailable && (
          <div className="focus-launcher">
            <button
              type="button"
              className={`context-btn ${savingGroup === "bar" ? "open" : ""}`}
              data-tour="save-focus"
              onClick={() => setSavingGroupAt(savingGroup === "bar" ? false : "bar")}
              disabled={!canSaveGroup}
              title={saveGroupTitle(canSaveGroup, currentSaveable, focusActive)}
            >
              ⤓ Save focus
            </button>
            {savingGroup === "bar" && (
              <div className="focus-save-popover">
                <SaveGroupForm
                  initialName={unusedGroupName(activeLoadedGroup?.name ?? focusLabel ?? "Focus group", focusGroups)}
                  onCancel={() => setSavingGroupAt(false)}
                  onSave={saveCurrentGroup}
                />
              </div>
            )}
          </div>
        )}
        <div className="focus-launcher">
          <button
            type="button"
            className={`context-btn primary ${focusPanelOpen ? "open" : ""}`}
            data-tour="build-focus"
            onClick={() => setFocusPanelOpen((o) => !o)}
            title={focusActive
              ? "Edit the focus group, or define a new one (words, attributes, or drawing)"
              : "Build a focus group: in words, by attributes, or by drawing on the map"}
          >
            {focusActive ? "✎ Edit focus" : "⊕ Build focus group"}
          </button>
        </div>
      </div>
    </div>
  );
}
