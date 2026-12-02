#!/usr/bin/env python3
"""Write the bundle's deployed jobs, pipelines, experiment and Lakebase project
to a JSON file the app serves on its Documentation page ("Where everything
lives").

Usage: workspace-resources.py <target> <profile> <out.json>

Reads `databricks bundle summary`, so it reflects the LAST deploy of <target>:
build after a deploy for current links (a first-ever build has none yet; the
app then shows only the links it can build from its own env). Never fails the
build: on any error it writes nothing and says why.
"""
import json
import subprocess
import sys
from pathlib import Path

target, profile, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
repo = Path(__file__).resolve().parents[2]


def cli(*args):
    return subprocess.run(["databricks", *args, "-p", profile, "-o", "json"],
                          cwd=repo, capture_output=True, text=True, check=True).stdout


try:
    summary = json.loads(cli("bundle", "summary", "-t", target))
except Exception as e:  # noqa: BLE001 — any failure just means no baked links
    detail = getattr(e, "stderr", "") or str(e)
    print(f"  workspace links: skipped (bundle summary failed: {detail.strip()[:200]})")
    sys.exit(0)

res = summary.get("resources", {})


def entries(kind):
    return {key: {"name": r.get("name") or key, "url": r["url"]}
            for key, r in res.get(kind, {}).items() if r.get("url")}


experiment = None
file_path = summary.get("workspace", {}).get("file_path")
if file_path:
    try:
        exp = json.loads(cli("experiments", "get-by-name", f"{file_path}/ml_experiment"))["experiment"]
        experiment = {"name": exp["name"], "id": exp["experiment_id"]}
    except Exception:  # noqa: BLE001 — the experiment exists only after a training run
        pass

lakebase = None
for r in res.get("postgres_projects", {}).values():
    pid = (r.get("id") or "").removeprefix("projects/")
    if pid:
        lakebase = {"name": r.get("display_name") or pid, "id": pid}

data = {
    "target": target,
    "jobs": entries("jobs"),
    "pipelines": entries("pipelines"),
    "experiment": experiment,
    "lakebase": lakebase,
}
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(data, indent=2) + "\n")
print(f"  workspace links: {len(data['jobs'])} jobs, {len(data['pipelines'])} pipelines"
      f"{', experiment' if experiment else ''}{', Lakebase' if lakebase else ''} (target {target})")
