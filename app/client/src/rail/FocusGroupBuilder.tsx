// The "Build focus group" overlay: the current group's status and save, and
// the three ways to define one (words, attributes, a drawn shape), plus the
// saved groups.
import type { Dispatch, SetStateAction } from "react";
import { fmtNum } from "../format";
import { unitLabel } from "../units";
import type { FocusSummary } from "../mapTypes";
import {
  CUSTOMER_CLASS_OPTIONS,
  USAGE_BAND_OPTIONS,
  ENGAGEMENT_OPTIONS,
  ISSUE_FLAG_OPTIONS,
  type FilterState,
  emptyFilterState,
  toggleSet,
  togglePartition,
  FilterGroup,
} from "../filters";
import { unusedGroupName, type SavedFocusGroup } from "../appState";
import { SaveGroupForm, SavedGroupsSection, fmtSavedDate, saveGroupTitle } from "./SavedFocusGroups";
import type { GenieTurn } from "./GenieAnswer";

export function FocusGroupBuilder({
  setFocusPanelOpen, focusActive, focusSummary, cohortReady, focusLabel, clearFocus, savedStateAvailable, canSaveGroup, currentSaveable, savingGroup, setSavingGroup, saveCurrentGroup, activeLoadedGroup, focusGroups, groupNote, loadFocusGroup, filters, setFilters, nActiveFilters, applyFiltersAsFocus, genieTurns, askInput, setAskInput, asking, askElapsed, submitAsk, selectTool, setSelectTool, selectionPoly, clearSelection, dotsVisible,
}: {
  setFocusPanelOpen: (open: boolean) => void;
  focusActive: boolean;
  focusSummary: FocusSummary | null;
  // The authoritative count is in (otherwise the count shown is provisional).
  cohortReady: boolean;
  focusLabel: string | null;
  clearFocus: () => void;
  savedStateAvailable: boolean;
  canSaveGroup: boolean;
  currentSaveable: boolean;
  savingGroup: false | "panel" | "bar";
  setSavingGroup: (open: boolean) => void;
  saveCurrentGroup: (name: string) => Promise<string | null>;
  activeLoadedGroup: SavedFocusGroup | null;
  focusGroups: SavedFocusGroup[];
  groupNote: string | null;
  loadFocusGroup: (g: SavedFocusGroup) => Promise<boolean>;
  filters: FilterState;
  setFilters: Dispatch<SetStateAction<FilterState>>;
  nActiveFilters: number;
  applyFiltersAsFocus: () => void;
  genieTurns: GenieTurn[];
  askInput: string;
  setAskInput: (v: string) => void;
  asking: boolean;
  askElapsed: number;
  submitAsk: (q?: string) => Promise<void>;
  selectTool: null | "box" | "lasso";
  setSelectTool: (t: null | "box" | "lasso") => void;
  selectionPoly: [number, number][] | null;
  clearSelection: () => void;
  dotsVisible: boolean;
}) {
  return (
    <>
      <div className="focus-panel-scrim" onClick={() => setFocusPanelOpen(false)} />
      <div className="focus-panel">
        <div className="focus-panel-head">
          <span>Focus group</span>
          <button type="button" className="map-chat-reset" onClick={() => setFocusPanelOpen(false)}>Done</button>
        </div>

        {focusActive && focusSummary ? (
          <div className="focus-status active">
            <span className="focus-status-count">
              {cohortReady ? (
                <>
                  <strong>{fmtNum(focusSummary.cohortLocations)}</strong> of {fmtNum(focusSummary.territoryLocations)} {unitLabel(focusSummary.territoryLocations, "premise")} in focus
                </>
              ) : focusSummary.cohortLocations > 0 ? (
                // Provisional count while layers + summary are loading —
                // shown immediately for optimistic selections so the panel
                // isn't blank while the warehouse round-trips complete.
                <><strong>~{fmtNum(focusSummary.cohortLocations)}</strong> in focus (counting…)</>
              ) : (
                <>Counting…</>
              )}
            </span>
            <div className="focus-status-actions">
              {/* Frame focus lives on the top bar now — no need to
                  duplicate it here. */}
              {savedStateAvailable && (
                <button
                  type="button"
                  className="focus-chip-btn"
                  onClick={() => setSavingGroup(true)}
                  disabled={!canSaveGroup || savingGroup === "panel"}
                  title={saveGroupTitle(canSaveGroup, currentSaveable, focusActive)}
                >Save…</button>
              )}
              <button type="button" className="focus-chip-btn focus-chip-clear" onClick={clearFocus} title="Clear the focus group">Clear</button>
            </div>
            {activeLoadedGroup && activeLoadedGroup.locations !== null && (
              <div className="focus-saved-was">
                Saved with {fmtNum(activeLoadedGroup.locations)} {unitLabel(activeLoadedGroup.locations, "premise")} on {fmtSavedDate(activeLoadedGroup.created_at)}
              </div>
            )}
            {savingGroup === "panel" && (
              <SaveGroupForm
                initialName={unusedGroupName(activeLoadedGroup?.name ?? focusLabel ?? "Focus group", focusGroups)}
                onCancel={() => setSavingGroup(false)}
                onSave={saveCurrentGroup}
              />
            )}
          </div>
        ) : nActiveFilters > 0 ? (
          <div className="focus-status empty">
            No focus group yet — your {nActiveFilters} attribute filter{nActiveFilters > 1 ? "s" : ""} {nActiveFilters > 1 ? "are" : "is"} slicing
            the map live; use {nActiveFilters > 1 ? "them" : "it"} as a focus group below, or{" "}
            <button type="button" className="focus-chip-btn focus-chip-clear" onClick={() => setFilters(emptyFilterState())}>clear {nActiveFilters > 1 ? "them" : "it"}</button>.
          </div>
        ) : (
          <div className="focus-status empty">No focus group yet — define one with any method below.</div>
        )}

        <div className="focus-section">
          <div className="focus-section-label">① Describe in words</div>
          <form className="focus-ask" onSubmit={(e) => { e.preventDefault(); submitAsk(); setFocusPanelOpen(false); }}>
            <input
              placeholder={genieTurns.length ? "Ask a follow-up…" : "e.g. customers who complain about high bills"}
              value={askInput}
              onChange={(e) => setAskInput(e.target.value)}
              disabled={asking}
            />
            <button type="submit" disabled={asking || !askInput.trim()}>{asking ? `…${askElapsed}s` : "Ask"}</button>
          </form>
        </div>

        <div className="focus-section">
          <div className="focus-section-label">
            ② Pick attributes
            {nActiveFilters > 0 && (
              <button type="button" className="map-chat-reset" onClick={() => setFilters(emptyFilterState())}>Clear all</button>
            )}
          </div>
          <FilterGroup
            label="Customer class"
            options={CUSTOMER_CLASS_OPTIONS}
            selected={filters.customerClass}
            onToggle={(v) => setFilters((f) => ({ ...f, customerClass: togglePartition(f.customerClass, v) }))}
          />
          <FilterGroup
            label="Usage vs peers"
            options={USAGE_BAND_OPTIONS}
            selected={filters.usageBand}
            onToggle={(v) => setFilters((f) => ({ ...f, usageBand: togglePartition(f.usageBand, v) }))}
          />
          <FilterGroup
            label="Engagement"
            options={ENGAGEMENT_OPTIONS}
            selected={filters.engagement}
            onToggle={(v) => setFilters((f) => ({ ...f, engagement: togglePartition(f.engagement, v) }))}
          />
          <FilterGroup
            label="Issue flags (any)"
            options={ISSUE_FLAG_OPTIONS}
            selected={filters.issueFlags}
            onToggle={(v) => setFilters((f) => ({ ...f, issueFlags: toggleSet(f.issueFlags, v) }))}
          />
          <div className="focus-hint-sm">Add a flag to require it — none = no restriction.</div>
          <button
            type="button"
            className="context-btn primary focus-apply"
            onClick={applyFiltersAsFocus}
            disabled={nActiveFilters === 0}
            title="Make these attributes your focus group"
          >
            Use {nActiveFilters ? `${nActiveFilters} attribute${nActiveFilters > 1 ? "s" : ""}` : "attributes"} as focus group
          </button>
        </div>

        <div className="focus-section">
          <div className="focus-section-label">③ Draw on map</div>
          <div className="focus-draw">
            <button
              type="button"
              className={`map-select-btn ${selectTool === "box" ? "active" : ""}`}
              onClick={() => { setSelectTool("box"); setFocusPanelOpen(false); }}
            >
              ▭ Box
            </button>
            <button
              type="button"
              className={`map-select-btn ${selectTool === "lasso" ? "active" : ""}`}
              onClick={() => { setSelectTool("lasso"); setFocusPanelOpen(false); }}
            >
              ◯ Lasso
            </button>
            {(selectionPoly || selectTool) && (
              <button type="button" className="map-select-clear" onClick={clearSelection}>Clear shape</button>
            )}
          </div>
          <div className="focus-hint-sm">{dotsVisible ? "Then drag on the map to select customers." : "Then drag on the map to select this region's hexes."}</div>
        </div>

        {savedStateAvailable && (
          <SavedGroupsSection
            groups={focusGroups}
            activeId={activeLoadedGroup?.group_id ?? null}
            note={groupNote}
            onLoad={async (g) => { if (await loadFocusGroup(g)) setFocusPanelOpen(false); }}
          />
        )}
      </div>
    </>
  );
}
