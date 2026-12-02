# Databricks notebook source
# MAGIC %md
# MAGIC # Basemap: Protomaps planet → regional PMTiles → UC volume
# MAGIC
# MAGIC Cuts four archives and writes them to the `basemap` volume, where the app
# MAGIC loads them and serves the map's tiles:
# MAGIC
# MAGIC - `region`: streets and labels for the territory's bounding box, padded, zoom 0–15.
# MAGIC - `overview`: streets and labels for the continental US, zoom 0–6.
# MAGIC - `terrain-region` / `terrain-overview`: elevation for the same two areas
# MAGIC   (zoom 0–12 and 0–6), which the Terrain layer shades as hillshade.
# MAGIC
# MAGIC `manifest.json` is written last; the app only switches to a set whose
# MAGIC manifest names it. The requests carry a bounding box, never customer data.
# MAGIC
# MAGIC **Sources:** `https://build.protomaps.com` (OpenStreetMap data, ODbL) and
# MAGIC `https://download.mapterhorn.com` (elevation; for the US, USGS 3DEP and
# MAGIC Copernicus GLO-30).
# MAGIC Design: `docs/basemap-design.md`.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "customer_360")
dbutils.widgets.text("volume", "basemap")
# "minlon,minlat,maxlon,maxlat"; empty = derive from target_geoids / seed point.
dbutils.widgets.text("bbox", "")
dbutils.widgets.text("target_geoids", "")
dbutils.widgets.text("seed_lat", "")
dbutils.widgets.text("seed_lon", "")
dbutils.widgets.text("region_maxzoom", "15")
dbutils.widgets.text("force", "false")

import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
from datetime import datetime, timezone

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def _check(value: str, label: str) -> str:
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check(dbutils.widgets.get("schema").strip(), "schema")
volume = _check(dbutils.widgets.get("volume").strip(), "volume")
region_maxzoom = int(dbutils.widgets.get("region_maxzoom").strip())
force = dbutils.widgets.get("force").strip().lower() == "true"
if not 6 <= region_maxzoom <= 15:
    raise ValueError(f"region_maxzoom must be 6-15, got {region_maxzoom}")

volume_path = f"/Volumes/{catalog}/{schema}/{volume}"
spark.sql(f"CREATE VOLUME IF NOT EXISTS `{catalog}`.`{schema}`.`{volume}` COMMENT 'Basemap tiles (Protomaps PMTiles) the app serves for the map.'")

# Continental US, for the zoomed-out view.
OVERVIEW_BBOX = (-125.0, 24.0, -66.0, 50.0)
OVERVIEW_MAXZOOM = 6
# Mapterhorn's planet archive stops at zoom 12 (512 px tiles, ~20 m/px here);
# the map overzooms it, which is plenty for hillshade.
TERRAIN_MAXZOOM = 12
REGION_PAD_DEG = 0.3
SEED_HALF_DEG = 0.6

# COMMAND ----------

# MAGIC %md
# MAGIC ## Region bounding box

# COMMAND ----------


def _parse_bbox(s: str) -> tuple[float, float, float, float]:
    parts = [float(p) for p in s.split(",")]
    if len(parts) != 4:
        raise ValueError(f"bbox needs 4 numbers, got {s!r}")
    w, s_, e, n = parts
    if not (-180 <= w < e <= 180 and -90 <= s_ < n <= 90):
        raise ValueError(f"bbox out of range or inverted: {s!r}")
    return w, s_, e, n


def _county_bbox(geoids: list[str]):
    if not geoids or not spark.catalog.tableExists(f"`{catalog}`.`{schema}`.raw_counties"):
        return None
    try:
        return _county_bbox_sql(geoids)
    except Exception as e:  # e.g. ST functions unavailable: fall back to the seed point
        print(f"County bbox unavailable ({type(e).__name__}): {str(e)[:200]}")
        return None


def _county_bbox_sql(geoids: list[str]):
    df = spark.sql(
        f"""
        SELECT min(st_xmin(g)) AS w, min(st_ymin(g)) AS s, max(st_xmax(g)) AS e, max(st_ymax(g)) AS n
        FROM (SELECT st_geomfromwkb(wkb_geometry) AS g
              FROM `{catalog}`.`{schema}`.raw_counties WHERE GEOID IN ({",".join("?" for _ in geoids)}))
        """,
        args=geoids,
    )
    r = df.first()
    if r is None or r.w is None:
        return None
    return (r.w - REGION_PAD_DEG, r.s - REGION_PAD_DEG, r.e + REGION_PAD_DEG, r.n + REGION_PAD_DEG)


bbox_arg = dbutils.widgets.get("bbox").strip()
geoids = [g.strip() for g in dbutils.widgets.get("target_geoids").split(",") if g.strip()]
if any(not re.fullmatch(r"\d{5}", g) for g in geoids):
    raise ValueError(f"target_geoids must be 5-digit county GEOIDs: {geoids}")

if bbox_arg:
    region_bbox, bbox_source = _parse_bbox(bbox_arg), "bbox parameter"
elif (cb := _county_bbox(geoids)) is not None:
    region_bbox, bbox_source = cb, f"counties {','.join(geoids)} + {REGION_PAD_DEG}° pad"
else:
    lat, lon = float(dbutils.widgets.get("seed_lat")), float(dbutils.widgets.get("seed_lon"))
    region_bbox = (lon - SEED_HALF_DEG, lat - SEED_HALF_DEG, lon + SEED_HALF_DEG, lat + SEED_HALF_DEG)
    bbox_source = f"seed point ± {SEED_HALF_DEG}°"

region_bbox = tuple(round(v, 4) for v in region_bbox)
print(f"Region bbox: {region_bbox} ({bbox_source}), maxzoom {region_maxzoom}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Latest planet build, and skip if already current

# COMMAND ----------

# Protomaps' CDN rejects urllib's default User-Agent with a 403.
_UA = {"User-Agent": "customer-360-basemap-refresh"}
with urllib.request.urlopen(urllib.request.Request("https://build-metadata.protomaps.dev/builds.json", headers=_UA), timeout=60) as r:
    builds = json.load(r)
build = max(builds, key=lambda b: b["key"])
build_key = build["key"]
if not re.fullmatch(r"\d{8}\.pmtiles", build_key):
    raise ValueError(f"Unexpected build key {build_key!r}")
planet_url = f"https://build.protomaps.com/{build_key}"
print(f"Planet build: {build_key} (Protomaps {build.get('version')})")

# Mapterhorn publishes one planet archive with no dated builds; its md5 in the
# download list identifies the version. Terrain is optional: if Mapterhorn
# can't be reached, streets still publish (see the extract step).
terrain_url = "https://download.mapterhorn.com/planet.pmtiles"
terrain_version = None
try:
    with urllib.request.urlopen(urllib.request.Request("https://download.mapterhorn.com/download_urls.json", headers=_UA), timeout=60) as r:
        terrain_planet = next(i for i in json.load(r)["items"] if i["name"] == "planet.pmtiles")
    if terrain_planet["url"] != terrain_url or not re.fullmatch(r"[0-9a-f]{32}", terrain_planet["md5sum"]):
        raise ValueError(f"unexpected planet entry: {terrain_planet}")
    terrain_version = terrain_planet["md5sum"]
    print(f"Terrain: Mapterhorn planet {terrain_version}")
except Exception as e:
    print(f"Terrain version unavailable ({type(e).__name__}): {str(e)[:200]}")

manifest_path = f"{volume_path}/manifest.json"
wanted = {"build": build_key, "region_bbox": list(region_bbox), "region_maxzoom": region_maxzoom}
if terrain_version:
    wanted["terrain_version"] = terrain_version
current = {}
if os.path.exists(manifest_path):
    with open(manifest_path) as f:
        current = json.load(f)
    if not force and all(current.get(k) == v for k, v in wanted.items()):
        dbutils.notebook.exit(f"Basemap already current ({build_key}); set force=true to rebuild.")

# COMMAND ----------

# MAGIC %md
# MAGIC ## pmtiles CLI (pinned, checksum-verified)

# COMMAND ----------

PMTILES_VERSION = "1.31.2"
PMTILES_SHA256 = {
    "x86_64": "3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f",
    "arm64": "f8bd47e7ea866863489cad588fbaf2f31f42e5821f7a03f009b3769f05801cb1",
}
arch = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine().lower()]

work = tempfile.mkdtemp(prefix="basemap_")
tarball = os.path.join(work, "pmtiles.tar.gz")
_cli_url = f"https://github.com/protomaps/go-pmtiles/releases/download/v{PMTILES_VERSION}/go-pmtiles_{PMTILES_VERSION}_Linux_{arch}.tar.gz"
with urllib.request.urlopen(urllib.request.Request(_cli_url, headers=_UA), timeout=300) as r, open(tarball, "wb") as f:
    shutil.copyfileobj(r, f)
with open(tarball, "rb") as f:
    digest = hashlib.sha256(f.read()).hexdigest()
if digest != PMTILES_SHA256[arch]:
    raise RuntimeError(f"pmtiles CLI checksum mismatch: {digest}")
bin_dir = os.path.join(work, "bin")
with tarfile.open(tarball) as t:
    t.extract("pmtiles", bin_dir, filter="data")
pmtiles = os.path.join(bin_dir, "pmtiles")
os.chmod(pmtiles, 0o755)
print(subprocess.run([pmtiles, "version"], capture_output=True, text=True).stdout.strip())

# COMMAND ----------

# MAGIC %md
# MAGIC ## Extract, then publish to the volume

# COMMAND ----------


def _extract(name: str, source_url: str, bbox, maxzoom: int) -> dict:
    out = os.path.join(work, f"{name}.pmtiles")
    cmd = [pmtiles, "extract", source_url, out, f"--bbox={','.join(str(v) for v in bbox)}", f"--maxzoom={maxzoom}"]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"pmtiles extract {name} failed:\n{res.stderr[-2000:]}")
    h = hashlib.sha256()
    with open(out, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    size = os.path.getsize(out)
    print(f"{name}: {size / 1e6:.1f} MB")
    # Content-addressed name: a rebuild never overwrites the file being served.
    return {"path": out, "file": f"{name}-{h.hexdigest()[:16]}.pmtiles", "bytes": size, "sha256": h.hexdigest(),
            "bbox": list(bbox), "maxzoom": maxzoom}


archives = {
    "region": _extract("region", planet_url, region_bbox, region_maxzoom),
    "overview": _extract("overview", planet_url, OVERVIEW_BBOX, OVERVIEW_MAXZOOM),
}

# Terrain is optional. If it can't be cut, keep the previous build's terrain
# (same bbox) rather than drop the layer; failing that, publish streets only.
TERRAIN = ("terrain-region", "terrain-overview")
try:
    if not terrain_version:
        raise RuntimeError("Mapterhorn version unavailable")
    archives["terrain-region"] = _extract("terrain-region", terrain_url, region_bbox, TERRAIN_MAXZOOM)
    archives["terrain-overview"] = _extract("terrain-overview", terrain_url, OVERVIEW_BBOX, OVERVIEW_MAXZOOM)
except Exception as e:
    print(f"Terrain not rebuilt ({type(e).__name__}): {str(e)[:300]}")
    prev = current.get("archives", {})
    if current.get("region_bbox") == list(region_bbox) and all(
        n in prev and os.path.exists(f"{volume_path}/{prev[n]['file']}") for n in TERRAIN
    ):
        for n in TERRAIN:
            archives[n] = prev[n]
        terrain_version = current.get("terrain_version")
        print("Keeping the previous terrain archives.")
    else:
        terrain_version = None
        for n in TERRAIN:  # a half-cut pair never reaches the manifest
            archives.pop(n, None)
        print("Publishing streets only; the Terrain layer stays disabled until a refresh succeeds.")
    wanted.pop("terrain_version", None)
    if terrain_version:
        wanted["terrain_version"] = terrain_version

# The territory's elevation range (2nd–98th percentile, metres), which the
# Terrain layer's colour ramp spans: a fixed ramp would show a flat territory
# as one colour. Sampled from zoom 9 tiles (Terrarium: R*256 + G + B/256 - 32768);
# sea level and below (ocean, bathymetry) is left out so a coastline doesn't
# stretch the ramp. Optional: without it the client falls back to a default range.
def _elevation_range(archive_path: str, bbox, z: int = 9):
    import math
    from io import BytesIO

    import numpy as np
    from PIL import Image

    w, s_, e, n = bbox
    tx = lambda lon: int((lon + 180) / 360 * 2**z)
    ty = lambda lat: int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * 2**z)
    vals = []
    for x in range(tx(w), tx(e) + 1):
        for y in range(ty(n), ty(s_) + 1):
            r = subprocess.run([pmtiles, "tile", archive_path, str(z), str(x), str(y)], capture_output=True)
            if r.returncode or not r.stdout:
                continue
            a = np.asarray(Image.open(BytesIO(r.stdout)).convert("RGB"), dtype=np.float64)
            vals.append((a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768).ravel())
    v = np.concatenate(vals) if vals else np.array([])
    v = v[v > 0]
    if v.size == 0:
        return None
    lo, hi = (round(float(x)) for x in np.percentile(v, [2, 98]))
    return [lo, max(hi, lo + 20)]


# Only for freshly cut terrain; kept terrain keeps its recorded range.
if "path" in archives.get("terrain-region", {}):
    try:
        elevation = _elevation_range(archives["terrain-region"]["path"], region_bbox)
    except Exception as e:
        print(f"Elevation range unavailable ({type(e).__name__}): {str(e)[:200]}")
        elevation = None
    if elevation:
        archives["terrain-region"]["elevation"] = elevation
    print(f"Territory elevation range: {elevation}")

# Archives first, then the manifest, which switches readers over.
for a in archives.values():
    if "path" in a:  # kept terrain is already on the volume
        shutil.copyfile(a.pop("path"), f"{volume_path}/{a['file']}")

manifest = {
    **wanted,
    "built_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    "protomaps_version": build.get("version"),
    "bbox_source": bbox_source,
    "archives": archives,
}
# A plain overwrite: renaming over an existing file isn't reliable on the
# Volumes FUSE mount, and the file is small enough to be written in one piece.
with open(manifest_path, "w") as f:
    json.dump(manifest, f, indent=2)

# A running app keeps serving the previous set until its next manifest check,
# so keep that set and drop anything older.
keep = {a["file"] for a in archives.values()} | {a["file"] for a in current.get("archives", {}).values()}
for stale in (f for f in os.listdir(volume_path) if f.endswith(".pmtiles") and f not in keep):
    os.remove(f"{volume_path}/{stale}")

shutil.rmtree(work, ignore_errors=True)
print(json.dumps(manifest, indent=2))
