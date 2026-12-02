// Viewport helpers with no Vite or DOM dependency, so Node tools (the parity
// harness, the offline scale check) share them with the app.

// Zoom → H3 resolution. The AUTO default per zoom — deliberately on the
// granular side so the zoomed-out view isn't a handful of giant hexes. Used
// until the user pins an absolute level via the density slider.
export function h3ResolutionForZoom(zoom: number): number {
  if (zoom <= 7)  return 6;
  if (zoom <= 9)  return 7;
  if (zoom <= 11) return 8;
  return 9;
}

// The bounds a MapLibre map of widthPx × heightPx shows at this centre and
// zoom (512 px tiles), for the perf and parity tools.
export function viewportBounds(lat: number, lon: number, zoom: number, widthPx = 1400, heightPx = 900) {
  const degPerPx = 360 / (512 * 2 ** zoom);
  const halfW = (widthPx * degPerPx) / 2;
  const halfH = (heightPx * degPerPx * Math.cos((lat * Math.PI) / 180)) / 2;
  return { south: lat - halfH, north: lat + halfH, west: lon - halfW, east: lon + halfW };
}
