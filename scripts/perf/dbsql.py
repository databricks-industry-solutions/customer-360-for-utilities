"""Minimal Statement Execution client for the perf/parity scripts.

Shells out to the Databricks CLI (`databricks api post ...`) so it reuses the
CLI profile's auth — no SDK, no token handling. Standard library only.

Parameters are always passed as Statement Execution named parameters
(`:name` in the SQL); values are never interpolated into SQL text.
"""

from __future__ import annotations

import json
import re
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
QUERIES_DIR = REPO / "app" / "config" / "queries"
# Fixture entities per dataset (find_fixtures.py writes it; parity/latency read it).
FIXTURES = REPO / "app" / "tests" / "fixtures" / "test_entities.json"

_PARAM_DECL = re.compile(r"^\s*--\s*@param\s+(\w+)\s+(\w+)", re.MULTILINE)


class SqlError(RuntimeError):
    pass


@dataclass
class Result:
    statement_id: str
    columns: list[str]
    rows: list[list]


def _cli(profile: str, method: str, path: str, body: dict | None = None) -> dict:
    cmd = ["databricks", "api", method, path, "-p", profile, "-o", "json"]
    if body is not None:
        cmd += ["--json", json.dumps(body)]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise SqlError(f"{method} {path} failed: {p.stderr.strip() or p.stdout.strip()}")
    return json.loads(p.stdout) if p.stdout.strip() else {}


def render(sql: str, catalog: str, schema: str) -> str:
    """Substitute the {{catalog}}/{{schema}} tokens the deployed app seds at boot."""
    return sql.replace("{{catalog}}", catalog).replace("{{schema}}", schema)


def declared_params(sql: str) -> dict[str, str]:
    """`-- @param name TYPE` declarations in a query file → {name: TYPE}."""
    return {m.group(1): m.group(2).upper() for m in _PARAM_DECL.finditer(sql)}


def run(
    profile: str,
    warehouse_id: str,
    sql: str,
    params: dict[str, object] | None = None,
    param_types: dict[str, str] | None = None,
    timeout_s: int = 300,
) -> Result:
    """Run one statement and return every row (follows result chunks)."""
    body: dict = {
        "warehouse_id": warehouse_id,
        "statement": sql,
        "wait_timeout": "30s",
        "on_wait_timeout": "CONTINUE",
        "disposition": "INLINE",
        "format": "JSON_ARRAY",
    }
    if params:
        body["parameters"] = [
            {
                "name": k,
                "value": None if v is None else (str(v).lower() if isinstance(v, bool) else str(v)),
                **({"type": param_types[k]} if param_types and k in param_types else {}),
            }
            for k, v in params.items()
        ]
    r = _cli(profile, "post", "/api/2.0/sql/statements", body)
    sid = r["statement_id"]
    deadline = time.time() + timeout_s
    while r["status"]["state"] in ("PENDING", "RUNNING"):
        if time.time() > deadline:
            _cli(profile, "post", f"/api/2.0/sql/statements/{sid}/cancel")
            raise SqlError(f"statement {sid} timed out after {timeout_s}s")
        time.sleep(1)
        r = _cli(profile, "get", f"/api/2.0/sql/statements/{sid}")
    if r["status"]["state"] != "SUCCEEDED":
        err = r["status"].get("error", {})
        raise SqlError(f"statement {sid} {r['status']['state']}: {err.get('message', err)}")
    cols = [c["name"] for c in r["manifest"]["schema"].get("columns", [])]
    rows = list(r.get("result", {}).get("data_array") or [])
    nxt = r.get("result", {}).get("next_chunk_internal_link")
    while nxt:
        chunk = _cli(profile, "get", nxt)
        rows += chunk.get("data_array") or []
        nxt = chunk.get("next_chunk_internal_link")
    return Result(sid, cols, rows)


def _ready(m: dict) -> bool:
    # Metrics fill in after the query finishes: wait for the timing split, or
    # for an explicit cache-hit flag (cache hits carry no compile split).
    return "compilation_time_ms" in m or bool(m.get("result_from_cache"))


def query_metrics_batch(profile: str, statement_ids: list[str], tries: int = 20) -> dict[str, dict]:
    """Server-side metrics for many statements from query history, fetched in
    batched calls. History is eventually consistent, so poll until every
    statement is ready; after `tries`, return whatever partial metrics exist
    (a statement absent from history entirely is omitted)."""
    got: dict[str, dict] = {}
    todo = list(dict.fromkeys(statement_ids))
    for attempt in range(tries):
        for i in range(0, len(todo), 50):
            chunk = todo[i:i + 50]
            q = "&".join(f"filter_by.statement_ids={sid}" for sid in chunk)
            r = _cli(profile, "get", f"/api/2.0/sql/history/queries?include_metrics=true&max_results=100&{q}")
            for row in r.get("res", []):
                if row.get("query_id") in chunk and row.get("metrics"):
                    got[row["query_id"]] = row["metrics"]
        todo = [sid for sid in todo if not _ready(got.get(sid, {}))]
        if not todo:
            break
        time.sleep(2)
    return got
