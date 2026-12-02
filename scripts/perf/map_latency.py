#!/usr/bin/env python3
"""Map viewport latency: times the Explorer map's
warehouse-direct routes on a running app, the way the client calls them.

    python3 scripts/perf/map_latency.py -p <profile> --base-url https://<app-url> \\
        --center 41.98,-87.85 [--pans 8] [--program-id PRG-SMART-TSTAT] \\
        --out <out.json>

Viewports are what a 1400x900 px MapLibre map shows at each zoom (H3 resolution from
h3ResolutionForZoom in client/src/mapConstants.ts; dots load at zoom >= 10.5).
Each pan shifts the box by a random offset (seed recorded; a fresh one per
run by default), so no two requests carry the same bounds and the warehouse
result cache can't answer them — the report counts any cache hits. The custom
/api/genie/* routes don't cache in the app. The bounds query goes through AppKit's
analytics route, which caches per (query, params, user) for an hour, so only
its first call is a cold number.

Times are client-side (this machine → app → warehouse → back), so they
include the network round trip; requests ask for gzip as a browser does
(`kb` = decoded JSON, `wire_kb` = bytes sent); `floor_ms` is /api/config/client (no query)
for reference. With --warehouse-id, each request is also split into the
warehouse's own time from query history (queue, compile, execute, total):
requests run one at a time, so every statement that started inside a
request's window belongs to it. Needs CAN_VIEW history on the warehouse for
the app's identity (a workspace admin sees all).

With --browser <fixtures-dataset>, it then runs app/tests/e2e/map-latency.spec.ts
(Playwright, headed): the same real pans, zooms and filter changes on the same
app, once on the browser territory and once with ?map_territory=off (these
warehouse routes), timed from the camera settling to the frame that shows the
new data. Its report goes under "browser". Run the two parts one after the other,
never alongside another load on the warehouse.
"""

from __future__ import annotations

import argparse
import gzip
import datetime as dt
import json
import math
import os
import random
import statistics
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request

W_PX, H_PX = 1400, 900


def res_for_zoom(z: float) -> int:
    return 6 if z <= 7 else 7 if z <= 9 else 8 if z <= 11 else 9


def bounds(lat: float, lon: float, z: float) -> dict:
    deg_per_px = 360 / (512 * 2 ** z)  # MapLibre zoom: 512 px tiles
    half_w = W_PX * deg_per_px / 2
    half_h = H_PX * deg_per_px * math.cos(math.radians(lat)) / 2
    return {"south": lat - half_h, "north": lat + half_h, "west": lon - half_w, "east": lon + half_w}


def pct(xs, p):
    if not xs:
        return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, max(0, math.ceil(p / 100 * len(s)) - 1))], 1)


def summarize(xs):
    return {"n": len(xs), "p50": pct(xs, 50), "p95": pct(xs, 95), "max": round(max(xs), 1) if xs else None,
            "mean": round(statistics.mean(xs), 1) if xs else None}


def token(profile: str) -> str:
    out = subprocess.run(["databricks", "auth", "token", "-p", profile, "-o", "json"],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)["access_token"]


def call(base: str, tok: str, path: str, body: dict | None, sse: bool = False):
    data = None if body is None else json.dumps(body).encode()
    # Ask for gzip like a browser does; `wire` is the bytes actually sent.
    headers = {"Authorization": f"Bearer {tok}", "Content-Type": "application/json", "Accept-Encoding": "gzip"}
    if sse:
        headers["Accept"] = "text/event-stream"
    req = urllib.request.Request(base + path, data=data, method="GET" if body is None else "POST", headers=headers)
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=180) as r:
        wire = r.read()
        gz = r.headers.get("Content-Encoding") == "gzip"
    ms = (time.perf_counter() - t0) * 1000  # before decompressing: our own CPU isn't the app's time
    return ms, gzip.decompress(wire) if gz else wire, len(wire)


# (name, route, zoom, extra body) — the requests a viewport change fires.
SCENARIOS = [
    ("cells z8 (whole territory) premise grain", "/api/genie/cells", 8, {"grain": "premise"}),
    ("cells z10 (default view) premise grain", "/api/genie/cells", 10, {"grain": "premise"}),
    ("cells z10 (default view) customer grain", "/api/genie/cells", 10, {"grain": "customer"}),
    ("cells z12 (street) premise grain", "/api/genie/cells", 12, {"grain": "premise"}),
    ("points z11 (dots, attention sample)", "/api/genie/points", 11, {"limit": 35000, "sample": "attention"}),
    ("points z12.5 (dots, attention sample)", "/api/genie/points", 12.5, {"limit": 35000, "sample": "attention"}),
    ("points z10 pinned dots (uniform sample)", "/api/genie/points", 10, {"limit": 35000, "sample": "uniform"}),
    ("program-cells z10", "/api/genie/program-cells", 10, {"grain": "premise", "program_id": None}),
    ("active-outage-cells z10", "/api/genie/active-outage-cells", 10, {}),
    ("active-outage-points z12", "/api/genie/active-outage-points", 12, {}),
]
KPI_QUERIES = ["exec_territory_bounds"]


def history(profile: str, warehouse_id: str, start_ms: int, end_ms: int) -> list[dict]:
    """Every finished query on the warehouse that started in [start_ms, end_ms]."""
    rows, page = [], None
    while True:
        q = {"include_metrics": "true", "max_results": "1000",
             "filter_by.warehouse_ids": warehouse_id,
             "filter_by.query_start_time_range.start_time_ms": str(start_ms),
             "filter_by.query_start_time_range.end_time_ms": str(end_ms)}
        if page:
            q = {"page_token": page, "include_metrics": "true", "max_results": "1000"}
        out = subprocess.run(["databricks", "api", "get", "/api/2.0/sql/history/queries?" + urllib.parse.urlencode(q),
                              "-p", profile, "-o", "json"], capture_output=True, text=True, check=True).stdout
        d = json.loads(out)
        rows += d.get("res", [])
        page = d.get("next_page_token")
        if not page or not d.get("has_next_page", True):
            return rows


def split(rows: list[dict], windows: list[tuple[str, float, float]]) -> dict:
    """Per scenario, the warehouse's share of each request (summed over the
    request's statements), from query history."""
    per: dict[str, dict[str, list[float]]] = {}
    for name, t0, t1 in windows:
        mine = [r for r in rows if t0 <= r.get("query_start_time_ms", 0) <= t1]
        if not mine:
            continue
        acc = {"statements": len(mine), "total": 0.0, "compile": 0.0, "execute": 0.0, "queue": 0.0, "cache_hits": 0,
               # request start → first statement start (auth, app work, network in);
               # last statement end → response fully read (result fetch, JSON, network out)
               "before": min(r["query_start_time_ms"] for r in mine) - t0,
               "after": t1 - max(r.get("query_end_time_ms", t1) for r in mine)}
        for r in mine:
            m = r.get("metrics") or {}
            acc["total"] += m.get("total_time_ms", 0) or 0
            acc["compile"] += m.get("compilation_time_ms", 0) or 0
            acc["execute"] += m.get("execution_time_ms", 0) or 0
            started = m.get("query_compilation_start_timestamp")
            if started:
                acc["queue"] += max(0, started - r["query_start_time_ms"])
            acc["cache_hits"] += 1 if m.get("result_from_cache") else 0
        d = per.setdefault(name, {})
        for k, v in acc.items():
            d.setdefault(k, []).append(v)
    return {name: {k: (summarize(v) if k not in ("statements", "cache_hits") else sum(v)) for k, v in d.items()}
            for name, d in per.items()}


def run_browser(base: str, profile: str, dataset: str) -> dict:
    """app/tests/e2e/map-latency.spec.ts against the same app; its JSON report."""
    app_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "app")
    fd, out = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    env = {**os.environ, "E2E_MAP_LATENCY": "1", "E2E_MAP_LATENCY_OUT": out}
    r = subprocess.run(["npm", "run", "test:e2e", "--", "--base-url", base, "--dataset", dataset, "--profile", profile,
                        "tests/e2e/map-latency.spec.ts", "--headed", "--workers", "1"], cwd=app_dir, env=env)
    try:
        with open(out) as f:
            text = f.read()
        if not text:
            print(f"browser run failed (exit {r.returncode}), nothing measured")
            return {"failed": True, "exit": r.returncode}
        try:
            d = json.loads(text)
        except json.JSONDecodeError:
            print(f"browser run failed (exit {r.returncode}), unreadable report")
            return {"failed": True, "exit": r.returncode}
        if r.returncode != 0:
            print(f"browser run failed (exit {r.returncode}); keeping what it measured")
            d["failed"], d["exit"] = True, r.returncode
        for mode in ("territory", "warehouse"):
            m = d.get(mode)
            if not m:
                continue
            cam, fil = m.get("camera_ms", {}), m.get("filter_ms", {})
            print(f"browser {mode:10s} camera p50={cam.get('p50')} p95={cam.get('p95')}"
                  f"  filter p50={fil.get('p50')} p95={fil.get('p95')} ms"
                  f"  first paint {m.get('first_paint_ms')} ms")
        return d
    finally:
        os.unlink(out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-p", "--profile", required=True)
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--center", required=True, help="lat,lon of the territory seed")
    ap.add_argument("--pans", type=int, default=8)
    ap.add_argument("--program-id", default="PRG-SMART-TSTAT")
    ap.add_argument("--dataset", default="")
    ap.add_argument("--seed", type=int, help="pan offsets (default: random, recorded in the report — reusing one "
                    "repeats the same boxes, which the warehouse result cache then answers)")
    ap.add_argument("--warehouse-id", help="split each request into warehouse time from query history")
    ap.add_argument("--browser", metavar="FIXTURES_DATASET",
                    help="also time the map in the browser, territory vs warehouse routes "
                    "(app/tests/e2e/map-latency.spec.ts; the dataset names its fixtures)")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    lat0, lon0 = (float(x) for x in a.center.split(","))
    base = a.base_url.rstrip("/")
    tok, tok_at = token(a.profile), time.time()
    seed = a.seed if a.seed is not None else random.randrange(1 << 30)
    rnd = random.Random(seed)

    floor = []
    for _ in range(5):
        ms, _, _ = call(base, tok, "/api/config/client", None)
        floor.append(ms)
    print(f"floor (/api/config/client) p50={pct(floor, 50)} ms")

    results, windows = {}, []
    for name, path, z, extra in SCENARIOS:
        times, sizes, nbytes, wbytes, errors = [], [], [], [], 0
        span = bounds(lat0, lon0, z)
        jitter = min(0.08, (span["north"] - span["south"]) / 3)
        for _ in range(a.pans):
            if time.time() - tok_at > 1800:
                tok, tok_at = token(a.profile), time.time()
            b = bounds(lat0 + rnd.uniform(-jitter, jitter), lon0 + rnd.uniform(-jitter, jitter), z)
            body = {**b, "resolution": res_for_zoom(z), **extra}
            if "program_id" in body:
                body["program_id"] = a.program_id
            t_start = time.time() * 1000
            try:
                ms, payload, wire = call(base, tok, path, body)
                d = json.loads(payload)
                windows.append((name, t_start, t_start + ms))
                times.append(ms)
                sizes.append(d.get("count", 0))
                nbytes.append(len(payload))
                wbytes.append(wire)
            except Exception as e:  # noqa: BLE001
                errors += 1
                print(f"  {name}: {e}")
        results[name] = {"route": path, "zoom": z, "resolution": res_for_zoom(z), "ms": summarize(times),
                         "rows_p50": pct(sizes, 50), "kb_p50": pct([b / 1024 for b in nbytes], 50),
                         "wire_kb_p50": pct([b / 1024 for b in wbytes], 50), "errors": errors}
        s = results[name]["ms"]
        print(f"{name:44s} p50={s['p50']} p95={s['p95']} max={s['max']} ms  rows~{results[name]['rows_p50']}"
              f" kb~{results[name]['kb_p50']} wire_kb~{results[name]['wire_kb_p50']}"
              + (f"  errors={errors}" if errors else ""))

    kpis = {}
    if time.time() - tok_at > 1800:
        tok, tok_at = token(a.profile), time.time()
    for q in KPI_QUERIES:
        runs = []
        for _ in range(2):
            try:
                ms, _, _ = call(base, tok, f"/api/analytics/query/{q}", {"parameters": {}, "format": "JSON_ARRAY"}, sse=True)
                runs.append(round(ms, 1))
            except Exception as e:  # noqa: BLE001 — keep the route timings already collected
                print(f"  {q}: {e}")
                runs.append(None)
        kpis[q] = {"first_call_ms": runs[0], "repeat_call_ms": runs[1]}
        print(f"{q:44s} first={runs[0]} repeat={runs[1]} ms (AppKit cache: first may already be warm)")

    warehouse = {}
    if a.warehouse_id and windows:
        time.sleep(20)  # history is eventually consistent
        rows = history(a.profile, a.warehouse_id, int(windows[0][1]) - 1000, int(windows[-1][2]) + 1000)
        warehouse = split(rows, windows)
        for name, w in warehouse.items():
            print(f"{name:44s} warehouse total p50={w['total']['p50']} compile p50={w['compile']['p50']}"
                  f" execute p50={w['execute']['p50']} queue p50={w['queue']['p50']}"
                  f" | before p50={w['before']['p50']} after p50={w['after']['p50']} ms"
                  f"  ({w['statements']} statements, {w['cache_hits']} cache hits)")
    for name, w in warehouse.items():
        results[name]["warehouse_ms"] = w

    browser = run_browser(base, a.profile, a.browser) if a.browser else None

    report = {"mode": "map", "dataset": a.dataset, "base_url": base, "measured": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
              "center": [lat0, lon0], "viewport_px": [W_PX, H_PX], "pans": a.pans, "seed": seed,
              "floor_ms": summarize(floor), "routes": results, "kpis": kpis}
    if browser is not None:
        report["browser"] = browser
    with open(a.out, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    print(f"wrote {a.out}")
    return 1 if browser is not None and browser.get("failed") else 0


if __name__ == "__main__":
    raise SystemExit(main())
