// The basemap layer the map draws: the user's choice (kept in localStorage
// and their synced preferences), or Streets while terrain isn't available.
import { useMemo, useSyncExternalStore } from "react";
import { useSyncedPreference } from "../appState";
import { basemapStyle, isMapLayerId, type MapLayerId } from "./basemapStyle";
import { useBasemapAvailability } from "./BasemapControls";

const STREETS = basemapStyle("streets");
const MAP_LAYER_KEY = "c360-map-layer";

// One choice shared by the map's switcher and the Settings page.
// localStorage paints it at once; the saved preference (synced by the map,
// which is always mounted) follows the user across browsers.
// Storage can throw (blocked or private modes); the choice then lasts the
// session.
let choice: MapLayerId = (() => {
  try {
    const v = localStorage.getItem(MAP_LAYER_KEY);
    return isMapLayerId(v) ? v : "streets";
  } catch {
    return "streets";
  }
})();
const listeners = new Set<() => void>();
export function setMapLayer(l: MapLayerId): void {
  if (l === choice) return;
  choice = l;
  try { localStorage.setItem(MAP_LAYER_KEY, l); } catch { /* session only */ }
  listeners.forEach((f) => f());
}
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
export function useMapLayerChoice(): MapLayerId {
  return useSyncExternalStore(subscribe, () => choice);
}

export function useBasemapLayer() {
  const mapLayer = useMapLayerChoice();
  useSyncedPreference("mapLayer", mapLayer, setMapLayer);
  const basemap = useBasemapAvailability();
  // What's drawn: the saved choice, or Streets while the manifest hasn't
  // confirmed the elevation archives. Derived, so a build without terrain
  // never overwrites a saved Terrain choice.
  const shownLayer: MapLayerId = mapLayer === "terrain" && basemap.terrain ? "terrain" : "streets";
  const elevationKey = basemap.elevation?.join(",");
  const mapStyle = useMemo(
    () => (shownLayer === "terrain" ? basemapStyle("terrain", { elevation: basemap.elevation }) : STREETS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownLayer, elevationKey],
  );
  return { setMapLayer, basemap, shownLayer, mapStyle };
}
