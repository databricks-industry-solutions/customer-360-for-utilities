// The value choropleth: H3 cell rows as GeoJSON, the hex tier's zoom fade,
// and the MapLibre colour expressions.
import { cellToBoundary } from "h3-js";
import { DOTS_FADE_START, NUMERIC_COLOR_STOPS, NUMERIC_COLOR_STOPS_REVERSED, NULL_COLOR, THEME_PALETTE, DEFAULT_THEME_COLOR } from "../mapConstants";
import { numOrZero } from "../format";

export function h3ToPolygon(h3Index: string) {
  const boundary = cellToBoundary(h3Index);
  const ring = boundary.map(([lat, lng]) => [lng, lat]);
  ring.push(ring[0]);
  return { type: "Polygon" as const, coordinates: [ring] };
}

// Cell aggregate rows → GeoJSON polygons. Copies EVERY field on the row into
// feature.properties, so any `layer.property` renders without maintaining an
// allow-list here: add a metric to the SQL + a LAYERS entry and it just works.
// h3_index and dominant_theme stay strings; every other field is coerced
// numeric (the warehouse-direct routes return numbers as JSON strings). One
// mapper serves the base, program, and active-outage cell shapes alike.
export const CELL_STRING_FIELDS = new Set(["h3_index", "dominant_theme"]);
export function cellsToGeoJSON(rows: ReadonlyArray<Record<string, unknown>> | null | undefined) {
  const list = rows || [];
  if (list.length === 0) return { type: "FeatureCollection" as const, features: [] };
  // Every row in a batch shares one column set (a single SQL result shape), so
  // classify the metric columns ONCE here rather than per row — the map body
  // below then does no Object.keys()/Set lookups on the hot path (a viewport
  // can hold 20k+ cells at fine H3 resolution).
  const keys = Object.keys(list[0]);
  const hasTheme = keys.includes("dominant_theme");
  const numericKeys = keys.filter((k) => !CELL_STRING_FIELDS.has(k));
  return {
    type: "FeatureCollection" as const,
    features: list.map((r) => {
      const h3 = String(r.h3_index);
      const properties: Record<string, number | string> = { h3_index: h3 };
      // Empty / absent theme normalizes to "none" so the categorical palette's
      // "none" entry matches.
      if (hasTheme) properties.dominant_theme = (r.dominant_theme as string) || "none";
      for (const key of numericKeys) properties[key] = numOrZero(r[key] as number | string | null | undefined);
      return {
        type: "Feature" as const,
        properties,
        geometry: h3ToPolygon(h3),
      };
    }),
  };
}

// Minimum customer count for a cell to get its metric color. Set to 1 so
// every cell the data produces is painted — `exec_map_cells` only emits cells
// with at least one customer, so this colors them all. The population is a
// sparse sample (at res 9 the median cell has ~2 customers), so a higher guard
// would blank the bulk of fine-resolution cells; keeping it at 1 lets the
// choropleth densify continuously across the whole slider range.
export const MIN_CUSTOMERS_FOR_COLOR = 1;

// Zoom-driven hand-off for the value choropleth → customer dots. The hexagons
// carry the zoomed-out view at full strength below DOTS_FADE_START, then fade
// out FAST and EARLY — fully gone by HEX_FADE_END, well before the dots finish
// fading in (DOTS_FADE_END). The quick fade is deliberate: by this zoom the
// cells are at fine H3 resolution where the sampled population leaves many
// low-n cells painted gray/transparent, so a slow fade would leave a dark
// "puzzle" of sparse cells and seams hanging under the dots. Evaluated on the
// GPU per frame (MapLibre zoom expression), so it needs no React state.
export const HEX_FADE_END = 11.6;       // fill fully gone here (DOTS_FADE_START + 0.6)
export const HEX_LINE_FADE_END = 11.4;  // seams drop even sooner — they read as the "puzzle"
export const HEX_FILL_OPACITY: any = [
  "interpolate", ["linear"], ["zoom"],
  DOTS_FADE_START, 0.6,
  HEX_FADE_END, 0,
];
export const HEX_LINE_OPACITY: any = [
  "interpolate", ["linear"], ["zoom"],
  DOTS_FADE_START, 0.3,
  HEX_LINE_FADE_END, 0,
];
// Pinned-Hexes render mode: hold at the fade curves' own starting values
// (what hexes already look like below DOTS_FADE_START) at every zoom,
// instead of fading out — "this tier, always" rather than "this tier, for
// now".
export const HEX_FILL_OPACITY_PINNED = 0.6;
export const HEX_LINE_OPACITY_PINNED = 0.3;
// When a focus group is active, the choropleth cells ARE the cohort (the
// /cells query itself is scoped to the cohort's customers), so the base fill
// needs no dimming. A thin accent outline on
// those same cells traces the cohort's edge in the hex view only: ExplorerMap
// turns it off (not fades it) whenever dots are showing, so a box over dots
// shows just the dots' `in_focus` highlight, never a blue outline on each hex
// holding a selected dot. Pinned to Hexes, it stays at every zoom.
export const COHORT_OUTLINE_OPACITY = 0.9;

// MapLibre expression: interpolate a numeric property to a color stop.
// Normalizes by clamping to the dynamic [min, max] computed from the
// data so the gradient always uses the full range. Cells with too few
// customers fall through to NULL_COLOR (gray).
export function numericColorExpression(property: string, min: number, max: number, reversed: boolean): any {
  const range = max - min || 1;
  const stops = (reversed ? NUMERIC_COLOR_STOPS_REVERSED : NUMERIC_COLOR_STOPS).flatMap(
    ([t, c]) => [min + t * range, c],
  );
  return [
    "case",
    // Low-n guard: short-circuit to gray when the cell lacks customers.
    ["<", ["to-number", ["coalesce", ["get", "n_customers"], 0]], MIN_CUSTOMERS_FOR_COLOR],
    NULL_COLOR,
    ["all", ["has", property], ["!=", ["get", property], null]],
    ["interpolate", ["linear"], ["to-number", ["get", property]], ...stops],
    NULL_COLOR,
  ];
}

// MapLibre expression: discrete color per dominant theme.
// Same low-n guard so a single-complaint cell doesn't dominate visually.
export function categoricalColorExpression(property: string): any {
  const matchPairs = Object.entries(THEME_PALETTE).flatMap(([k, v]) => [k, v]);
  return [
    "case",
    ["<", ["to-number", ["coalesce", ["get", "n_customers"], 0]], MIN_CUSTOMERS_FOR_COLOR],
    NULL_COLOR,
    [
      "match",
      ["get", property],
      ...matchPairs,
      DEFAULT_THEME_COLOR,
    ],
  ];
}
