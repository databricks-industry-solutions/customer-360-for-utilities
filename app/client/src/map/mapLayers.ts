// The basemap layers the switcher offers. Shared with the server, which
// validates the saved `mapLayer` preference against it, so keep this module
// free of browser imports.
export const MAP_LAYERS = [
  { id: "streets", label: "Streets" },
  { id: "terrain", label: "Terrain" },
] as const;
export type MapLayerId = (typeof MAP_LAYERS)[number]["id"];
export const MAP_LAYER_IDS = MAP_LAYERS.map((l) => l.id) as [MapLayerId, ...MapLayerId[]];
export const isMapLayerId = (v: unknown): v is MapLayerId => MAP_LAYERS.some((l) => l.id === v);
