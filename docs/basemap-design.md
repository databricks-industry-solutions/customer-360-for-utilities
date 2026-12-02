# Self-hosted basemap (Protomaps PMTiles)

Status: IMPLEMENTED. Streets and Terrain layers. Refresh for Cook County, IL:
region 201.8 MB, overview 4.7 MB, terrain 24.4 + 15.8 MB, ~1 min.

## 1. Goal

The browser talks only to the app. The map's tiles, style, fonts and sprites
all come from the app; the tile data lives in a UC Volume and is refreshed by
a job. No viewport or territory ever reaches an outside service.

## 2. The pieces

| Piece | Source |
|---|---|
| Style JSON | built in the browser by `@protomaps/basemaps` (`dark` flavor), `client/src/map/basemapStyle.ts` |
| Vector tiles | PMTiles archives in a UC Volume, served by the app |
| Glyphs (label fonts) | vendored from `protomaps/basemaps-assets`, served as static files |
| Sprites (icons) | vendored from `protomaps/basemaps-assets` |
| Elevation tiles (Terrain layer) | PMTiles archives cut from Mapterhorn's planet archive, same volume |

## 3. Measured sizes

`pmtiles extract --dry-run` against the 2026-11-14 planet build
(Protomaps v4, planet maxzoom 15):

| Extract | bbox | Archive |
|---|---|---|
| Cook County, IL, z0–15 | -88.6,41.2,-87.2,42.5 | 193 MB |
| Cook County, z0–14 | same | 79 MB |
| Detroit tri-county (default), z0–15 | -84.2,41.8,-82.2,43.2 | 166 MB |
| Continental US, z0–6 | -125,24,-66,50 | 4.7 MB |
| Terrain, Cook County, z0–12 | -88.6,41.2,-87.2,42.5 | 24 MB |
| Terrain, continental US, z0–6 | -125,24,-66,50 | 16 MB |

Apps limits that shape the design: 10 MB per deployed file, ephemeral disk
(size unstated), 6 GB RAM on Medium.

## 4. Design

### 4.1 Archives per target

- `region.pmtiles`: the territory bbox, padded, z0–15. Full detail where
  users work.
- `overview.pmtiles`: the continental US, z0–6. Context when users zoom out.

The style draws `overview` below z7 and `region` from z7 up (the overview's
land and water fills stay on at every zoom, under the region, so lakes beyond
the bbox still read): the same
`@protomaps/basemaps` layer list is generated once per source, with
`maxzoom: 7` / `minzoom: 7` on the layers. Outside the padded bbox at z7+
only those coarse overview fills show. That's acceptable because the app is
always opened on its own territory.

The Terrain layer adds two elevation archives on the same bboxes and zoom
bands: `terrain-region` (z0–12) and `terrain-overview` (z0–6). Mapterhorn's
planet archive (Terrarium-encoded WebP, 512 px tiles) stops at z12, about
20 m/px at this latitude; the map overzooms it, which is enough for shading.
Its higher-zoom archives are split by area and not needed.

z15 rather than z14: z15 is where the planet build carries building
footprints and most POI/street labels. 193 MB is affordable in memory
(§4.3). z14 with overzoom stays the fallback if memory ever gets tight.

### 4.2 Building the archives: `basemap_refresh` job

A new bundle job with one notebook task (`src/10_ingest/basemap/01_extract.py`):

1. Resolve the bbox: the `basemap_bbox` variable if set, otherwise the
   bounds of the target's counties (`target_geoids`) from the TIGER table,
   padded by ~0.3°; if that table doesn't exist yet, `seed_lat`/`seed_lon` ±0.6°.
2. Pick the latest planet build from `build-metadata.protomaps.dev/builds.json`.
3. Read Mapterhorn's version: the planet archive's md5 in
   `download.mapterhorn.com/download_urls.json` (it has no dated builds).
   The job skips when the planet build, the Mapterhorn version, the bbox and the region
   zoom all match the current manifest.
4. Download the `pmtiles` CLI (pinned version + checksum) and run
   `pmtiles extract` four times (region, overview, terrain-region,
   terrain-overview) into local temp storage. Terrain is optional: if
   Mapterhorn can't be reached or an extract fails, the job keeps the
   previous build's terrain (same bbox) or publishes streets only.
5. Measure the territory's elevation range: the 2nd–98th percentile of the
   z9 `terrain-region` tiles, recorded as `elevation` on that archive. The
   Terrain colour ramp spans it (§4.4). If it can't be measured, the client
   uses a default range.
6. Copy the archives into the `basemap` volume, then write `manifest.json`
   (build key, bbox, sizes, sha256) last, so a reader never sees a half-written set.

Protomaps' CDN returns 403 to urllib's default User-Agent, so the job sends a
generic one (`customer-360-basemap-refresh`).

Network: outbound to Protomaps and Mapterhorn only at build time, like the existing
FEMA/TIGER/weather downloads. No user or customer data is sent: the request is
for a bbox.

Schedule: monthly (basemap data changes slowly), plus a run during initial
setup. It isn't part of `customer_360_job`, so ETL reruns don't refetch it.

The `basemap` volume is a bundle `volumes:` resource in the main schema.
The app gets `READ_VOLUME` through an app `uc_securable` resource, so no
grant script change is needed. The basemap is not customer data, so the app
reads it as the SP in both `sp` and `obo` modes.

### 4.3 Serving: in-memory, Range-aware

New server module `server/basemap.ts`:

- At boot, download `manifest.json` and the archives from the volume via
  the Files API into `Buffer`s (~250 MB, ~5 s). Concurrent requests during the
  load await the same promise, for at most 30 s, then get a 503.
- `region` and `overview` are required. The two terrain archives come as a
  pair or not at all; a manifest without them still serves streets, and the
  client disables the Terrain layer. Terrain loads after streets, so the
  first map view doesn't wait for it; if it fails, streets keep serving and
  terrain is retried after 5 min. An archive whose sha256 is unchanged
  across builds is reused, not re-read.
- `GET /api/basemap/:name.pmtiles` (name ∈ region | overview |
  terrain-region | terrain-overview): honour `Range`
  (206 + `Content-Range`), `ETag` = sha256 from the manifest,
  `Cache-Control: private, max-age=86400`. No gzip: tiles inside are already
  compressed.
- Every 6 h, re-read `manifest.json` and swap the buffers if the build changed.
  A failed reload keeps the previous archives serving and is retried after
  5 min. A missing catalog/schema disables the routes (503) without throwing.
- If the volume has no manifest (refresh job never run), the route returns
  503 and the client falls back to a plain dark background with a one-line
  notice. The data layers still work.

Why not the alternatives: shipping the archives inside the app hits the
10 MB file limit; proxying each Range request to the Files API adds a
workspace round trip to every tile; writing to local disk works but the disk
size is unstated, and the territory payload already shows that holding
data in memory works here.

### 4.4 Client

- `pmtiles` npm package: `addProtocol("pmtiles", ...)` once, before
  `<Map>` mounts.
- `client/src/map/basemapStyle.ts` builds the style with
  `@protomaps/basemaps` (`layers(...)`, `namedFlavor("dark")`, `lang: "en"`),
  with sources `pmtiles://<app>/api/basemap/{region,overview}.pmtiles`,
  `glyphs: /basemap/fonts/{fontstack}/{range}.pbf`, `sprite: /basemap/sprites/v4/dark`.
- Fonts and sprites from `protomaps/basemaps-assets` (pinned commit) go into
  `client/public/basemap/`. Only the font stacks the dark style uses, and only
  the Latin glyph ranges, to keep the bundle small.
- Glyphs load through a small `c360-glyphs://` protocol: a range that isn't
  shipped (a label in a non-Latin script) gets an empty glyph set rather than
  a 404 or the SPA's `index.html`, which MapLibre can't parse.
- The style's background is set to the dark flavor's land colour, so the edge
  of the region extract at z7+ doesn't show as a lighter box.
- If a data layer's contrast against the basemap regresses, adjust the
  basemap's background/land colours, not the data layers.
- Credits: `Protomaps © OpenStreetMap`, plus `© Mapterhorn` (linking to its
  attribution page) on the Terrain layer. They sit with the scale bar in one
  row along the bottom-left, under the legend; the bottom-right is the Ask the
  Map panel's. OpenStreetMap's license needs them visible.

#### Layers

A switcher under the zoom buttons (`client/src/map/BasemapControls.tsx`):

- **Streets**: the style above.
- **Terrain**: streets plus, for each zoom band, a `color-relief` layer
  (dark green to tan by elevation) and a multidirectional `hillshade` layer,
  both above the land fills and below water, roads and labels. The region's
  ramp spans the territory's measured elevation range from the manifest; the
  overview's spans 0–3000 m. Hillshade alone is invisible on flat ground
  (Cook County's relief is about 100 m); the ramp is what shows the moraines
  and river valleys.

Switching passes the new style to MapLibre as a diff, so the data layers
(the hex source, the deck.gl dots) stay in place. The choice is a user
preference (`mapLayer`, synced through `/api/me`, cached in localStorage);
a saved Terrain choice falls back to Streets when the manifest has no
elevation archives.

### 4.5 Housekeeping

- `NOTICE`: `pmtiles`, `@protomaps/basemaps` (BSD-3-Clause), Noto fonts (OFL),
  sprites licence, OSM data (ODbL).
- README / in-app docs "Where everything lives": the basemap volume and job.

## 5. Verification

1. Dry-run sizes (done, §3).
2. Run `basemap_refresh` on a dev target; check the volume contents + manifest.
3. Local app against that target: DevTools network shows zero non-app
   origins; Range requests return 206; pan/zoom across the z6/z7 handoff.
4. Deploy the app to the dev target; same checks; memory headroom in app metrics.
5. Re-run `map-latency.spec.ts` to confirm no regression in first paint.


## 6. Open items

- Satellite imagery (e.g. USDA NAIP, public domain) is not built: at z16 the
  Cook County extract is about 3 GB, too large to hold in memory, so it would
  need Range reads through to the volume (the Files API supports `Range`)
  and a GDAL tiling step in the job.
- Address search/geocoding is out of scope (the app searches its own
  premises in Lakebase, not addresses).
