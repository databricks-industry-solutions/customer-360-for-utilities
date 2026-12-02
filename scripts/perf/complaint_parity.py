#!/usr/bin/env python3
"""Complaint layer vs drill-in parity, per grain, against a running app.

    python3 scripts/perf/complaint_parity.py --base-url <app url> -p <profile> \\
        [--resolution 7] [--hexes 8]

For each grain (customer, premise) it reads the complaint-volume layer from
/api/genie/cells, then for the busiest hexes (plus one with no complaints)
clicks each one the way the map does (/api/focus/set with a `hex` definer and
the grain) and reads the rail's "Complaints 90d" from /api/genie/group. The
cell's sum_complaints_90d must equal the rail's count for that grain, and at
premise grain the cell's unmapped count must equal the rail's. Exits 1 on any
mismatch. It runs once with all complaints and once with a theme selected
(--theme, default: the most common dominant theme), since the theme filter
narrows the layer, the rail and the dots together.

Writes app_focus_set rows under throwaway `parity-*` session ids and clears
them afterwards. Auth: the profile's OAuth token (`databricks auth token`),
sent only to --base-url.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.request
import uuid

# The whole globe: the cells query only filters lat/lon by these bounds, so this
# returns every hex in the territory.
WORLD = {"south": "-90", "north": "90", "west": "-180", "east": "180"}
NO_FILTERS = {"customerClasses": "", "usageBands": "", "engagementTiers": "", "issueFlags": ""}


def app_token(profile: str) -> str:
    p = subprocess.run(["databricks", "auth", "token", "-p", profile, "-o", "json"],
                       capture_output=True, text=True, check=True)
    return json.loads(p.stdout)["access_token"]


class App:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.token = token

    def post(self, path: str, body: dict) -> dict:
        req = urllib.request.Request(
            f"{self.base}{path}", data=json.dumps(body).encode(), method="POST",
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=180) as resp:
            return json.loads(resp.read().decode())


def num(v) -> int:
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return 0


def fetch_cells(app: App, grain: str, resolution: int, theme: str) -> list[dict]:
    return app.post("/api/genie/cells", {
        "resolution": resolution, **WORLD, **NO_FILTERS,
        "complaint_theme": theme, "sessionId": "", "grain": grain,
    })["cells"]


def check_grain(app: App, grain: str, resolution: int, n_hexes: int, theme: str) -> list[str]:
    cells = fetch_cells(app, grain, resolution, theme)
    tag = f"{grain}{f' [theme {theme}]' if theme else ''}"
    if not cells:
        return [f"{tag}: /cells returned no hexes"]
    busiest = sorted(cells, key=lambda c: -num(c.get("sum_complaints_90d")))[:n_hexes]
    quiet = [c for c in cells if num(c.get("sum_complaints_90d")) == 0][:1]
    failures = []
    layer_total = sum(num(c.get("sum_complaints_90d")) for c in cells)
    print(f"{tag}: {len(cells)} hexes at res {resolution}, layer total {layer_total} complaints")
    for cell in busiest + quiet:
        hex_id = cell["h3_index"]
        sid = f"parity-{uuid.uuid4().hex[:12]}"
        try:
            app.post("/api/focus/set", {"sessionId": sid, "hex": {"cellId": hex_id, "resolution": resolution},
                                        "grain": grain, "subjectKey": hex_id})
            iss = app.post("/api/genie/group", {"sessionId": sid, "complaintTheme": theme}).get("issues") or {}
        finally:
            try:
                app.post("/api/focus/clear", {"sessionId": sid})
            except Exception as e:  # noqa: BLE001
                print(f"  warning: could not clear {sid}: {e}", file=sys.stderr)
        layer = num(cell.get("sum_complaints_90d"))
        rail = num(iss.get("total_complaints_90d_premise" if grain == "premise" else "total_complaints_90d"))
        ok = layer == rail
        line = f"  {hex_id}  layer={layer:5d}  rail={rail:5d}"
        if grain == "premise":
            lu, ru = num(cell.get("n_complaints_unmapped")), num(iss.get("complaints_90d_unmapped"))
            ok = ok and lu == ru
            line += f"  unmapped layer={lu} rail={ru}"
        print(line + ("" if ok else "  MISMATCH"))
        if not ok:
            failures.append(f"{tag} {hex_id}: {line.strip()}")
    return failures


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base-url", required=True, help="Deployed app URL")
    ap.add_argument("-p", "--profile", required=True, help="Databricks CLI profile for the app token")
    ap.add_argument("--resolution", type=int, default=7, help="H3 resolution 5-9 (default 7)")
    ap.add_argument("--hexes", type=int, default=8, help="Busiest hexes to click per grain (default 8)")
    ap.add_argument("--theme", default=None,
                    help="Complaint sub_category for the themed pass (default: most common dominant theme)")
    a = ap.parse_args()
    app = App(a.base_url, app_token(a.profile))
    theme = a.theme
    if theme is None:
        counts: dict[str, int] = {}
        for c in fetch_cells(app, "customer", a.resolution, ""):
            t = c.get("dominant_theme") or "none"
            if t != "none":
                counts[t] = counts.get(t, 0) + 1
        theme = max(counts, key=counts.get) if counts else ""
    failures = []
    for th in ("", theme) if theme else ("",):
        for grain in ("customer", "premise"):
            failures += check_grain(app, grain, a.resolution, a.hexes, th)
    if failures:
        print(f"\nFAIL: {len(failures)} mismatch(es)", file=sys.stderr)
        for f in failures:
            print(f"  {f}", file=sys.stderr)
        return 1
    print("\nPASS: complaint layer matches the drill-in rail at both grains")
    return 0


if __name__ == "__main__":
    sys.exit(main())
