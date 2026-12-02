#!/usr/bin/env python3
"""Latency harness. Writes a JSON report; exits 1 when
a threshold is exceeded.

    # Warehouse server time for every drawer warehouse query x fixture key (query history)
    python3 scripts/perf/latency.py warehouse --dataset mydata -p <profile> \\
        --warehouse-id <id> [--sql-ref main] [--queries premise_load_profile,...] \\
        [--repeat 3] [--max-p95-ms 5000] --out <out.json>

    # App route time: POST the app's analytics query route (sp or obo path,
    # read from /api/config/client) on a running app
    python3 scripts/perf/latency.py route --dataset mydata -p <profile> \\
        --base-url https://<app-url> --warehouse-id <id> [--queries ...] --out ...
    (--warehouse-id only reads the dataset's as-of month for the load-profile
    queries; or pass --param year_month=YYYY-MM instead.)

Warehouse mode times each query wrapped as `SELECT * FROM (<query>)
WHERE rand() >= 0` (the wrapper adds a trivial filter; queries whose output
has duplicate column names can't be wrapped and are reported as errors). It runs each statement through Statement Execution, then reads
compile / execution / total time and bytes read from query history — the same
numbers as the query-history UI. Each run is wrapped in an always-true
nondeterministic filter (`rand() >= 0`) so the warehouse result cache can't
serve it; any run history still reports as a cache hit is excluded and counted.

Route mode authenticates to the app with the profile's OAuth token
(`databricks auth token`). AppKit caches query results in memory per
(query, params, user), so only the first call per key is a real cold-path
number; --repeat > 1 measures the cached path too and both are reported.

Browser drawer time comes from the Playwright suite, not this script:
`(cd app && npm run test:e2e -- --base-url <url> --profile <p> --latency-out <file>)`
(the runner truncates the file and defaults to one worker).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dbsql  # noqa: E402
import parity  # noqa: E402  (fixture loading + parameter sets)

# The drawers' warehouse queries (everything else in a drawer is read from
# Lakebase, through the /api/entity routes).
DRAWER_QUERIES = ["customer_load_profile", "premise_load_profile"]


def pct(xs: list[float], p: float) -> float | None:
    if not xs:
        return None
    xs = sorted(xs)
    k = (len(xs) - 1) * p
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return round(xs[lo] + (xs[hi] - xs[lo]) * (k - lo), 1)


def summarize(xs: list[float]) -> dict:
    return {"n": len(xs), "p50": pct(xs, 0.5), "p95": pct(xs, 0.95), "max": max(xs) if xs else None,
            "mean": round(statistics.mean(xs), 1) if xs else None}


def query_sql(name: str, ref: str | None) -> str:
    rel = f"app/config/queries/{name}.sql"
    if ref:
        s = parity.git_show(ref, rel)
        if s is None:
            raise SystemExit(f"{rel} not found at {ref}")
        return s
    return (dbsql.REPO / rel).read_text()


def warehouse(a, ds, names) -> dict:
    out = {}
    for name in names:
        raw = query_sql(name, a.sql_ref)
        types = dbsql.declared_params(raw)
        sql = dbsql.render(raw, ds["catalog"], ds["schema"])
        sets = parity.param_sets(types, ds["entities"], a.overrides)
        if not sets:
            print(f"  {name}: SKIPPED — no value for {sorted(types)}"
                  " (non-key params: pass --param NAME=VALUE)", file=sys.stderr)
        # Run every statement first (sequentially, so runs don't contend), then
        # read all their history metrics in one batched lookup.
        done, errors = [], []
        for label, vals in sets:
            for _ in range(a.repeat):
                # A nondeterministic, always-true filter keeps the result cache
                # out (it ignores comments, and folds a constant nonce away).
                # Wrapping drops the inner ORDER BY guarantee — fine for timing.
                body = sql.strip().rstrip(";").rstrip()
                stmt = f"SELECT * FROM (\n{body}\n) WHERE rand() >= 0"
                try:
                    r = dbsql.run(a.profile, a.warehouse_id, stmt, vals, types)
                except dbsql.SqlError as e:
                    # e.g. a query whose output has duplicate column names can't
                    # be wrapped in SELECT *; record it and keep timing the rest.
                    errors.append(f"[{label}] {e}")
                    print(f"  {name} [{label}] statement error: {e}", file=sys.stderr)
                    continue
                done.append((label, r))
        metrics = dbsql.query_metrics_batch(a.profile, [r.statement_id for _, r in done])
        runs, cache_hits, missing = [], 0, 0
        for label, r in done:
            m = metrics.get(r.statement_id)
            if not m:
                missing += 1
                print(f"  {name} [{label}] no history metrics for {r.statement_id}", file=sys.stderr)
                continue
            if m.get("result_from_cache"):
                cache_hits += 1
                continue
            runs.append({
                "fixture": label, "statement_id": r.statement_id, "rows": len(r.rows),
                "total_ms": m.get("total_time_ms"),
                "compile_ms": m.get("compilation_time_ms"),
                "exec_ms": m.get("execution_time_ms"),
                "read_bytes": m.get("read_bytes"),
            })
        tot = [x["total_ms"] for x in runs if x["total_ms"] is not None]
        out[name] = {
            "total_ms": summarize(tot),
            "compile_ms": summarize([x["compile_ms"] for x in runs if x["compile_ms"] is not None]),
            "exec_ms": summarize([x["exec_ms"] for x in runs if x["exec_ms"] is not None]),
            "read_mb_p50": pct([x["read_bytes"] / 1e6 for x in runs if x["read_bytes"] is not None], 0.5),
            "cache_hits_excluded": cache_hits,
            "missing_metrics": missing,
            "statement_errors": errors,
            "runs": runs,
        }
        s = out[name]["total_ms"]
        print(f"{name:32s} n={s['n']:3d} p50={s['p50']} p95={s['p95']} max={s['max']} ms"
              + (f"  ({cache_hits} cache hits excluded)" if cache_hits else "")
              + (f"  ({missing} without metrics)" if missing else "")
              + (f"  ({len(errors)} statement errors)" if errors else ""))
    return out


# AppKit's client markers (sql.string / sql.number / ...) — what the browser
# actually sends as __sql_type, whatever type the query file declares.
_MARKER = {"STRING": "STRING", "BOOLEAN": "BOOLEAN", "DATE": "DATE", "TIMESTAMP": "TIMESTAMP"}


def marker_type(declared: str) -> str:
    return _MARKER.get(declared.upper(), "NUMERIC")


def app_token(profile: str) -> str:
    p = subprocess.run(["databricks", "auth", "token", "-p", profile, "-o", "json"],
                       capture_output=True, text=True, check=True)
    return json.loads(p.stdout)["access_token"]


def sse_has_error(body: str) -> bool:
    """Same rule as sseHasError in app/tests/e2e/fixtures.ts (keep in sync): an `event: error`, or a data payload that is
    an error object (type "error", or an error/code field with no type)."""
    if re.search(r"^event:\s*error", body, re.M):
        return True
    for line in body.splitlines():
        if not line.startswith("data:"):
            continue
        try:
            d = json.loads(line[5:].strip())
        except ValueError:
            continue
        if isinstance(d, dict) and (d.get("type") == "error"
                                    or (d.get("type") is None and (d.get("error") is not None or d.get("code") is not None))):
            return True
    return False


def app_auth_mode(base: str, token: str) -> str:
    """The auth mode the app reports at /api/config/client. Both modes use the
    same analytics route; the server picks the identity per query file."""
    req = urllib.request.Request(f"{base}/api/config/client", headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode()).get("authMode", "sp")


def route(a, ds, names) -> dict:
    token = app_token(a.profile)
    base = a.base_url.rstrip("/")
    path = "/api/analytics/query"
    print(f"timing {path}/<key> (app auth mode: {app_auth_mode(base, token)})")
    out = {}
    for name in names:
        types = dbsql.declared_params(query_sql(name, None))
        first, warm, errors = [], [], 0
        sets = parity.param_sets(types, ds["entities"], a.overrides)
        if not sets:
            print(f"  {name}: SKIPPED — no value for {sorted(types)}"
                  " (non-key params: pass --warehouse-id or --param NAME=VALUE)", file=sys.stderr)
        for label, vals in sets:
            body = json.dumps({"parameters": {k: {"__sql_type": marker_type(types[k]), "value": v} for k, v in vals.items()},
                               "format": "JSON_ARRAY"}).encode()
            for i in range(a.repeat):
                req = urllib.request.Request(
                    f"{base}{path}/{name}", data=body, method="POST",
                    headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                             "Accept": "text/event-stream"})
                t0 = time.perf_counter()
                try:
                    with urllib.request.urlopen(req, timeout=120) as resp:
                        payload = resp.read().decode()
                    ms = (time.perf_counter() - t0) * 1000
                    if sse_has_error(payload):
                        errors += 1
                        print(f"  {name} [{label}] error payload: {payload[:200]}", file=sys.stderr)
                        continue
                except Exception as e:  # noqa: BLE001
                    errors += 1
                    print(f"  {name} [{label}] {e}", file=sys.stderr)
                    continue
                (first if i == 0 else warm).append(round(ms, 1))
        out[name] = {"first_call_ms": summarize(first), "repeat_call_ms": summarize(warm), "errors": errors}
        s = out[name]["first_call_ms"]
        print(f"{name:32s} first n={s['n']:3d} p50={s['p50']} p95={s['p95']} ms"
              + (f"  errors={errors}" if errors else ""))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", choices=["warehouse", "route"])
    ap.add_argument("--dataset", required=True)
    ap.add_argument("-p", "--profile", required=True)
    ap.add_argument("--warehouse-id")
    ap.add_argument("--base-url")
    ap.add_argument("--sql-ref", help="warehouse mode: time the query files at the merge-base with this git ref")
    ap.add_argument("--queries", help="comma-separated (default: the drawer queries)")
    ap.add_argument("--repeat", type=int, default=1)
    ap.add_argument("--max-p95-ms", type=float, help="fail if any query's p95 exceeds this")
    ap.add_argument("--param", action="append", default=[], metavar="NAME=VALUE",
                    help=f"non-key parameter value (defaults: {parity.PARAM_DEFAULTS})")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    a.overrides = parity.parse_params(a.param)
    if a.mode == "warehouse" and not a.warehouse_id:
        ap.error("warehouse mode needs --warehouse-id")
    if a.mode == "route" and not a.base_url:
        ap.error("route mode needs --base-url")

    if a.sql_ref:
        # Same "old" as parity.py: the merge-base with the ref, not its tip.
        a.sql_ref = parity.merge_base(a.sql_ref)
    ds = parity.load_dataset(a.dataset)
    if a.warehouse_id:  # route mode has no warehouse: pass --warehouse-id or --param year_month=...
        a.overrides = {**parity.dataset_defaults(a.profile, a.warehouse_id, ds), **a.overrides}
    names = a.queries.split(",") if a.queries else DRAWER_QUERIES
    unknown = [n for n in names
               if (parity.git_show(a.sql_ref, f"app/config/queries/{n}.sql") is None if a.sql_ref
                   else not (dbsql.QUERIES_DIR / f"{n}.sql").exists())]
    if unknown:
        ap.error(f"unknown query: {', '.join(unknown)}")
    started = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    results = warehouse(a, ds, names) if a.mode == "warehouse" else route(a, ds, names)

    key = "total_ms" if a.mode == "warehouse" else "first_call_ms"
    over = [n for n, r in results.items()
            if a.max_p95_ms and r[key]["p95"] is not None and r[key]["p95"] > a.max_p95_ms]
    # A query with no timed run, or any errored / unmeasured run, makes the
    # report incomplete — that fails the run even with no threshold set.
    incomplete = [n for n, r in results.items()
                  if r[key]["n"] == 0 or r.get("statement_errors") or r.get("missing_metrics") or r.get("errors")]
    report = {
        "mode": a.mode, "dataset": a.dataset, "started_at": started,
        "sql_ref": a.sql_ref or "working tree", "repeat": a.repeat,
        "fixtures": len(ds["entities"]), "max_p95_ms": a.max_p95_ms,
        "over_threshold": over, "incomplete": incomplete, "queries": results,
    }
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(report, indent=2) + "\n")
    print(f"\nreport -> {a.out}"
          + (f"\nOVER {a.max_p95_ms} ms p95: {', '.join(over)}" if over else "")
          + (f"\nINCOMPLETE (not timed, errors or missing metrics): {', '.join(incomplete)}" if incomplete else ""))
    return 1 if over or incomplete else 0


if __name__ == "__main__":
    sys.exit(main())
