// The self-hosted basemap's MapLibre style (docs/basemap-design.md).
//
// Tiles come from the app (/api/basemap/{region,overview}.pmtiles, served out
// of the basemap volume); fonts and sprites from client/public/basemap. The
// browser makes no third-party request for the map.
//
// Two sources: `overview` (continental US, z0–6) draws below OVERVIEW_TO_REGION_ZOOM,
// `region` (the territory, z0–15) from there up. The overview's land and water
// fills stay on at every zoom, under the region, so beyond the region's bbox
// lakes and coastlines still read (coarse, overzoomed) instead of plain land.
// The streets style is static: it does not wait on /api/basemap/manifest, so
// the map (and its first data request) mounts at once. Before the refresh job
// has run, the tile requests 503 and the map shows the plain background.
//
// Layers (MapLayerId): `streets` is the above; `terrain` adds, from the two
// elevation archives (same zoom bands), a colour ramp by elevation and
// multidirectional hillshade, above the land fills and below water, roads and
// labels. The territory's ramp spans its own elevation range (from the
// manifest), so relief shows even where the land is nearly flat. Switching is
// a style diff, so the data layers stay put.
import { addProtocol, type LayerSpecification, type StyleSpecification } from "maplibre-gl";
import { Protocol } from "pmtiles";
import { layers, namedFlavor } from "@protomaps/basemaps";

export const OVERVIEW_TO_REGION_ZOOM = 7;
export { MAP_LAYERS, isMapLayerId, type MapLayerId } from "./mapLayers";
import type { MapLayerId } from "./mapLayers";
const GLYPH_PROTOCOL = "c360-glyphs";
const ATTRIBUTION =
  '<a href="https://protomaps.com" target="_blank" rel="noopener">Protomaps</a> © <a href="https://openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
// Mapterhorn's attribution page lists every elevation source and its notice
// (also in NOTICE).
const TERRAIN_ATTRIBUTION = '<a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">© Mapterhorn</a>';
// Dark green (low) to tan (high), spread evenly over a range.
const RELIEF_COLORS = ["#1b2a24", "#24382c", "#33452f", "#4a5233", "#5f5a38", "#6e5e40", "#7a6a52"];
// The continental US overview, and a territory with no measured range.
const US_ELEVATION: [number, number] = [0, 3000];
const DEFAULT_ELEVATION: [number, number] = [150, 450];

let registered = false;

// Once, before the first <Map> mounts.
export function registerBasemapProtocols(): void {
  if (registered) return;
  registered = true;
  addProtocol("pmtiles", new Protocol().tile);
  // Only Latin glyph ranges are shipped. Any other range (a label in another
  // script) gets an empty glyph set instead of a 404 or the SPA's index.html,
  // which MapLibre would fail to parse; those characters just don't draw.
  addProtocol(GLYPH_PROTOCOL, async (params, abort) => {
    const url = params.url.replace(`${GLYPH_PROTOCOL}://`, "/");
    const r = await fetch(url, { signal: abort.signal });
    const type = r.headers.get("content-type") ?? "";
    // Not shipped: a 404, or the SPA fallback answering with index.html.
    if (r.status === 404 || (r.ok && type.includes("text/html"))) return { data: new ArrayBuffer(0) };
    // Anything else (a 401 or 5xx, a network error) throws, so MapLibre
    // doesn't cache an empty range in place of real glyphs.
    if (!r.ok) throw new Error(`glyphs ${r.status}: ${url}`);
    return { data: await r.arrayBuffer() };
  });
}

const origin = () => (typeof window === "undefined" ? "" : window.location.origin);

// The basemap layers for one source, limited to a zoom band. `keepFills`
// exempts fill layers from the band's maxzoom.
function zoomBand(source: string, band: { minzoom?: number; maxzoom?: number; keepFills?: boolean }): LayerSpecification[] {
  return layers(source, flavor, { lang: "en" })
    .filter((l) => l.type !== "background")
    .map((l) => {
      const capped = band.maxzoom != null && !(band.keepFills && l.type === "fill");
      return {
        ...l,
        id: `${source}-${l.id}`,
        ...(band.minzoom != null ? { minzoom: Math.max(l.minzoom ?? 0, band.minzoom) } : {}),
        ...(capped ? { maxzoom: Math.min(l.maxzoom ?? 24, band.maxzoom!) } : {}),
      } as LayerSpecification;
    });
}

// The dark flavor, with the background set to the land colour so the edge of
// the region extract (z7+) doesn't show as a lighter box.
const dark = namedFlavor("dark");
const flavor = { ...dark, background: dark.earth };

const archive = (name: string) => `pmtiles://${origin()}/api/basemap/${name}.pmtiles`;

// Tuned for the dark flavor: relief reads clearly without washing out the
// data layers drawn above.
function relief(source: string, band: { minzoom?: number; maxzoom?: number }, [lo, hi]: [number, number]): LayerSpecification[] {
  const stops = RELIEF_COLORS.flatMap((c, i) => [lo + ((hi - lo) * i) / (RELIEF_COLORS.length - 1), c]);
  return [
    {
      id: `relief-${source}`,
      type: "color-relief",
      source,
      ...band,
      paint: { "color-relief-opacity": 0.85, "color-relief-color": ["interpolate", ["linear"], ["elevation"], ...stops] as never },
    },
    {
      id: `hillshade-${source}`,
      type: "hillshade",
      source,
      ...band,
      paint: {
        "hillshade-method": "multidirectional",
        "hillshade-exaggeration": 0.8,
        "hillshade-shadow-color": ["rgba(0, 0, 0, 0.6)"],
        "hillshade-highlight-color": ["rgba(255, 255, 255, 0.18)"],
        "hillshade-illumination-direction": [315],
        "hillshade-illumination-altitude": [30],
      },
    },
  ];
}

// `layers` with `extra` inserted before the layer whose id is `beforeId`.
function insertBefore(layers: LayerSpecification[], beforeId: string, extra: LayerSpecification[]): LayerSpecification[] {
  const i = layers.findIndex((l) => l.id === beforeId);
  return i < 0 ? [...layers, ...extra] : [...layers.slice(0, i), ...extra, ...layers.slice(i)];
}

// `elevation`: the territory's range in metres (manifest terrain-region.elevation).
export function basemapStyle(layer: MapLayerId = "streets", opts: { elevation?: [number, number] } = {}): StyleSpecification {
  const terrain = layer === "terrain";
  let layers: LayerSpecification[] = [
    { id: "background", type: "background", paint: { "background-color": flavor.background } },
    ...zoomBand("overview", { maxzoom: OVERVIEW_TO_REGION_ZOOM, keepFills: true }),
    ...zoomBand("region", { minzoom: OVERVIEW_TO_REGION_ZOOM }),
  ];
  if (terrain) {
    layers = insertBefore(layers, "overview-water", relief("terrain-overview", { maxzoom: OVERVIEW_TO_REGION_ZOOM }, US_ELEVATION));
    layers = insertBefore(layers, "region-water", relief("terrain-region", { minzoom: OVERVIEW_TO_REGION_ZOOM }, opts.elevation ?? DEFAULT_ELEVATION));
  }
  const dem = (name: string) => ({ type: "raster-dem" as const, url: archive(name), encoding: "terrarium" as const, tileSize: 512, attribution: TERRAIN_ATTRIBUTION });
  return {
    version: 8,
    glyphs: `${GLYPH_PROTOCOL}://basemap/fonts/{fontstack}/{range}.pbf`,
    sprite: `${origin()}/basemap/sprites/v4/dark`,
    sources: {
      overview: { type: "vector", url: archive("overview"), attribution: ATTRIBUTION },
      region: { type: "vector", url: archive("region"), attribution: ATTRIBUTION },
      ...(terrain ? { "terrain-overview": dem("terrain-overview"), "terrain-region": dem("terrain-region") } : {}),
    },
    layers,
  };
}
