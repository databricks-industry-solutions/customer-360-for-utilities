import type { MapRef } from "react-map-gl/maplibre";

// Fly to fit `bbox` ([[west, south], [east, north]]), the zoom clamped to
// [minZoom, maxZoom]; fitBounds where the map can't compute the camera.
export function flyToBounds(
  m: MapRef,
  bbox: [[number, number], [number, number]],
  { padding, duration, minZoom = -Infinity, maxZoom }: { padding: number; duration: number; minZoom?: number; maxZoom: number },
) {
  const cam = typeof m.cameraForBounds === "function" ? m.cameraForBounds(bbox, { padding }) : null;
  if (cam && typeof cam.zoom === "number" && cam.center) {
    m.flyTo({ center: cam.center, zoom: Math.min(Math.max(cam.zoom, minZoom), maxZoom), duration });
  } else {
    m.fitBounds(bbox, { padding, duration, maxZoom });
  }
}
