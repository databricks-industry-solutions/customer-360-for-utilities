// Settings: the user's preferences in one place (each is also changeable
// where it's used: the top bar's theme toggle, the rail's collapse button,
// the map's layer switcher), plus the guided tour's launcher.
import { useState } from "react";
import { useAppState } from "../appState";
import { useBasemapAvailability } from "../map/BasemapControls";
import { MAP_LAYERS, type MapLayerId } from "../map/mapLayers";
import { setMapLayer, useMapLayerChoice } from "../map/useBasemapLayer";
import { TOUR_SPEEDS } from "../demo/registry";

type Theme = "dark" | "light";
type TourMode = "auto" | "step";

function Choice<T extends string | number | boolean>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string; disabled?: boolean; title?: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="settings-choice" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={o.value === value ? "active" : ""}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Row({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <div className="settings-row-title">{title}</div>
        {hint && <div className="fg-muted">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

export function SettingsView({ theme, onTheme, navCollapsed, onNavCollapsed, onStartTour }: {
  theme: Theme;
  onTheme: (t: Theme) => void;
  navCollapsed: boolean;
  onNavCollapsed: (c: boolean) => void;
  onStartTour: (mode: TourMode, speed: number) => void;
}) {
  const { available } = useAppState();
  const mapLayer = useMapLayerChoice();
  const basemap = useBasemapAvailability();
  const noTerrain = basemap.state !== "checking" && !basemap.terrain;
  const [tourMode, setTourMode] = useState<TourMode>("auto");
  const [tourSpeed, setTourSpeed] = useState(1);

  return (
    <div className="fg-view settings-view">
      <div className="data-model-toolbar">
        <span className="data-model-field"><span>Settings</span></span>
        <span className="fg-muted">
          {available
            ? "Saved to your account, so they follow you to any browser."
            : "Saved in this browser only (your account's saved settings are unavailable right now)."}
        </span>
      </div>

      <section className="card settings-card">
        <h2>Appearance</h2>
        <Row title="Theme">
          <Choice label="Theme" value={theme} onChange={onTheme}
            options={[{ value: "dark", label: "☾ Dark" }, { value: "light", label: "☀ Light" }]} />
        </Row>
        <Row title="Navigation" hint="Icons only gives the map more room. Ctrl/Cmd+B toggles it anywhere.">
          <Choice label="Navigation" value={navCollapsed} onChange={onNavCollapsed}
            options={[{ value: false, label: "Labels" }, { value: true, label: "Icons only" }]} />
        </Row>
      </section>

      <section className="card settings-card">
        <h2>Map</h2>
        <Row title="Basemap" hint={noTerrain && mapLayer === "terrain" ? "Terrain isn't available on this deployment yet, so the map shows Streets." : undefined}>
          <Choice<MapLayerId> label="Basemap" value={mapLayer} onChange={setMapLayer}
            options={MAP_LAYERS.map((l) => ({
              value: l.id, label: l.label,
              disabled: l.id === "terrain" && noTerrain && mapLayer !== "terrain",
              title: l.id === "terrain" && noTerrain ? "Terrain isn't available on this deployment" : undefined,
            }))} />
        </Row>
      </section>

      <section className="card settings-card">
        <h2>Guided tour</h2>
        <Row title="Mode" hint="Auto plays straight through; Step waits for Next after each step. Click anywhere during the tour to take over, then Resume.">
          <Choice label="Tour mode" value={tourMode} onChange={setTourMode}
            options={[{ value: "auto", label: "Auto" }, { value: "step", label: "Step" }]} />
        </Row>
        <Row title="Speed">
          <Choice label="Tour speed" value={tourSpeed} onChange={setTourSpeed}
            options={TOUR_SPEEDS.map((s) => ({ value: s, label: `${s}×` }))} />
        </Row>
        <div className="settings-actions">
          <button type="button" className="focus-chip-btn settings-primary" onClick={() => onStartTour(tourMode, tourSpeed)}>
            ▶ Start the tour
          </button>
          <span className="fg-muted">About 3½ minutes at 1×. Opens the Explorer.</span>
        </div>
      </section>
    </div>
  );
}
