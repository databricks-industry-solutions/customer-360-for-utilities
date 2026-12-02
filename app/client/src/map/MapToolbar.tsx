// The toolbar over the map: the layer (and its theme or program), what the
// layer shows, the render mode and hex density, and the map's status notes.
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { LAYERS, HEX_RES_MIN, HEX_RES_MAX, hexResReadout, COMPLAINT_THEME_GROUPS, type LayerSpec } from "../mapConstants";
import type { Grain } from "../subject";
import type { ProgramRow } from "../mapTypes";
import { rows } from "../queryUtils";
import { fmtNum } from "../format";
import type { ReferenceResult } from "../hooks/useReference";
import type { TerritoryStatus } from "./useTerritory";

export function MapToolbar({
  layerId, setLayerId, layer, grain, setGrain, preSnapGrainRef, complaintTheme, setComplaintTheme, programId, setProgramId, programs, baseCellsLoading, pointsLoading, programCellsLoading, activeCellsLoading, pointsError, renderModeLocked, effectiveRenderMode, setRenderMode, genieActive, dotsVisible, resolution, hexResOverride, setHexResOverride, pointsSampled, pointsShown, pointsTotal, territoryStatus, selectTool, clearSelection,
}: {
  layerId: string;
  setLayerId: (id: string) => void;
  layer: LayerSpec;
  grain: Grain;
  setGrain: Dispatch<SetStateAction<Grain>>;
  // The grain to restore on leaving a customer-only layer.
  preSnapGrainRef: MutableRefObject<'premise' | 'customer' | null>;
  complaintTheme: string;
  setComplaintTheme: (t: string) => void;
  programId: string | null;
  setProgramId: (id: string) => void;
  programs: ReferenceResult<ProgramRow>;
  baseCellsLoading: boolean;
  pointsLoading: boolean;
  programCellsLoading: boolean;
  activeCellsLoading: boolean;
  pointsError: string | null;
  renderModeLocked: boolean;
  effectiveRenderMode: "auto" | "dots" | "hex";
  setRenderMode: (m: "auto" | "dots" | "hex") => void;
  genieActive: boolean;
  dotsVisible: boolean;
  resolution: number;
  hexResOverride: number | null;
  setHexResOverride: (r: number | null) => void;
  pointsSampled: boolean;
  pointsShown: number;
  pointsTotal: number;
  territoryStatus: TerritoryStatus;
  selectTool: null | "box" | "lasso";
  clearSelection: () => void;
}) {
  return (
    <div className="map-toolbar">
      <div className="map-layer-picker">
        <label>Layer</label>
        <select value={layerId} onChange={(e) => {
          const newId = e.target.value;
          const spec = LAYERS.find((l) => l.id === newId);
          const supported = spec?.supportedGrains ?? (['premise', 'customer'] as const);
          const g = grain as 'premise' | 'customer';
          if (!supported.includes(g)) {
            // New layer doesn't support current grain — snap to customer and remember.
            preSnapGrainRef.current = g;
            setGrain(supported[0] as Grain);
          } else if (preSnapGrainRef.current !== null && supported.includes(preSnapGrainRef.current)) {
            // Returning from a customer-only layer — restore the remembered grain.
            setGrain(preSnapGrainRef.current as Grain);
            preSnapGrainRef.current = null;
          }
          setLayerId(newId);
        }}>
          {LAYERS.map((l) => (
            <option key={l.id} value={l.id}>{l.label}</option>
          ))}
        </select>
        {(baseCellsLoading || pointsLoading || (layer.needsProgram && programCellsLoading) || (layer.isLiveOutage && activeCellsLoading)) && (
          <span className="map-loading-pip" title="Updating…" />
        )}
        {pointsError && !pointsLoading && (
          <span className="map-loading-pip" style={{ background: "var(--red, #ef4444)", animation: "none" }} title="Customer dots unavailable — pan or zoom to retry" />
        )}
      </div>
      {/* Complaint volume can be focused on one complaint theme — pick a
          sub-category to recolor the map by just that theme's volume. */}
      {layerId === "complaints_per_1k" && (
        <div className="map-program-picker">
          <label>Theme</label>
          <select value={complaintTheme} onChange={(e) => setComplaintTheme(e.target.value)}>
            <option value="">All complaints</option>
            {COMPLAINT_THEME_GROUPS.map((g) => (
              <optgroup key={g.category} label={g.category}>
                {g.options.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      )}
      {/* Program sub-selection sits on its OWN row beneath the layer
          picker — program names are long, so keeping it inline pushed the
          select out past the toolbar box and over the map. */}
      {layer.needsProgram && (
        <div className="map-program-picker">
          <label>Program</label>
          <select
            value={programId || ""}
            onChange={(e) => setProgramId(e.target.value)}
            disabled={programs.loading}
          >
            {programs.error && (
              <option value="" disabled>Programs unavailable{programs.retrying ? " — retrying…" : ""}</option>
            )}
            {rows(programs.data).map((p) => (
              <option key={p.program_id} value={p.program_id}>{p.program_name}</option>
            ))}
          </select>
        </div>
      )}
      {/* The render mode (density cloud vs. individual dots) is already
          obvious from the map and spelled out by the legend, so we don't
          prepend a Density/Dots chip to the layer description. */}
      <div className="map-layer-desc">
        <span className="map-layer-desc-text">{
          grain === "premise"
            ? layer.id === "complaints_per_1k" ? "Complaints per 1,000 premises in the last 90 days. Complaints that can't be attributed to a specific address are excluded; the legend shows how many."
            : layer.id === "outage_exposure"   ? "Average outage minutes per premise in the last 90 days."
            : layer.id === "program_enrolled"  ? "Per-premise dots colored by enrollment in the selected program. Only the enrolled site lights up for multi-site customers. Zoomed out, a hex grid shaded by enrollment rate."
            : layer.description
            : layer.description
        }</span>
      </div>
      {/* Force dots or hexes at any zoom, instead of the automatic
          cross-fade. Disabled (and reads as Auto) during a Genie answer
          or the live-outage layer — both own their own rendering, so
          pinning a mode there wouldn't do anything. */}
      <div
        className="map-render-mode"
        title={renderModeLocked ? "Not available for this view" : "Force dots or hexes at any zoom, or follow the automatic zoom fade"}
      >
        <span className="map-select-label">Show</span>
        {(["auto", "dots", "hex"] as const).map((m) => (
          <button
            key={m}
            type="button"
            className={`map-select-btn ${effectiveRenderMode === m ? "active" : ""}`}
            disabled={renderModeLocked}
            onClick={() => setRenderMode(m)}
          >
            {m === "auto" ? "Auto" : m === "dots" ? "Dots" : "Hexes"}
          </button>
        ))}
      </div>
      {/* Hex-density slider — present whenever the hex choropleth is the
          view (zoomed out in Auto, or pinned to Hexes at any zoom; never
          during a Genie answer). Each position is an absolute H3
          resolution (5 coarse → 9 fine), so every notch visibly re-bins the
          grid. "Auto" returns to the per-zoom default. */}
      {!genieActive && (effectiveRenderMode === "hex" || (effectiveRenderMode === "auto" && !dotsVisible)) && (
        <div className="map-density" title="Set the hex size. Coarser = bigger regions, finer = smaller blocks. Auto follows the zoom level.">
          <span className="map-density-label">Hex density</span>
          <span className="map-density-end">coarser</span>
          <input
            type="range"
            min={HEX_RES_MIN}
            max={HEX_RES_MAX}
            step={1}
            value={resolution}
            onChange={(e) => setHexResOverride(Number(e.target.value))}
            aria-label="Hex density"
          />
          <span className="map-density-end">finer</span>
          {/* Persistent "Auto" toggle. Rendered whether or not a level is
              pinned so the slider track doesn't reflow when it appears.
              Highlighted (is-on) while the hex size follows the zoom; muted
              but clickable once the user has pinned a level, where clicking
              it returns to the per-zoom default. */}
          <button
            type="button"
            className={`map-density-reset${hexResOverride === null ? " is-on" : ""}`}
            onClick={() => setHexResOverride(null)}
            aria-pressed={hexResOverride === null}
            title={hexResOverride === null
              ? "On — hex size follows the zoom level"
              : "Back to the automatic size for this zoom"}
          >
            Auto
          </button>
          {/* Live readout of the resolution the slider currently maps to, so
              the hex size on the map is legible. "finest"/"coarsest" marks the
              ends of the available range (res 5/9). */}
          <span className="map-density-readout" title="Current hex size">
            {hexResReadout(resolution)}
          </span>
        </div>
      )}
      {/* Honesty guardrail: when the viewport's true customer count
          exceeds the /points cap, say so instead of silently truncating —
          seeing 15,000 dots with no count reads as "that's everyone".
          Only on the warehouse path: the territory draws every dot. */}
      {pointsSampled && (
        <div className="map-sample-pill" title="Zoom in or narrow filters to see every customer in view">
          Showing {fmtNum(pointsShown)} of {fmtNum(pointsTotal)}
        </div>
      )}
      {/* The territory downloads once per data build; until it's ready the
          map runs on the warehouse routes, so this is only a quiet note. */}
      {territoryStatus.kind === "loading" && (
        <div className="map-territory-note" title="Until the territory has downloaded, the map is served from the warehouse; after that, pans and filters are computed in the browser.">
          Loading territory… {(territoryStatus.loadedBytes / 1e6).toFixed(1)}
          {territoryStatus.totalBytes ? ` / ${(territoryStatus.totalBytes / 1e6).toFixed(1)}` : ""} MB
        </div>
      )}
      {/* While a draw tool is armed (from the Focus group panel), show a
          hint + a way to cancel right on the map. */}
      {selectTool && (
        <div className="map-select-bar">
          <span className="map-select-label">Drawing — drag on the map to select {dotsVisible ? "customers" : "region"}</span>
          <button type="button" className="map-select-clear" onClick={clearSelection}>Cancel</button>
        </div>
      )}
    </div>
  );
}
