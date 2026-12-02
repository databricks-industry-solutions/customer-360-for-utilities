#!/usr/bin/env python3
"""Parity diff: run two versions of each app query for every fixture key and
compare the results field by field.

    python3 scripts/perf/parity.py --dataset mydata -p <profile> \\
        --warehouse-id <id> [--old-ref main] [--queries premise_load_profile,...]

Mode today: OLD SQL vs NEW SQL. "Old" is each query file at the merge-base with
--old-ref (default `main`); "new" is the working tree. With no --queries, every query whose file
differs from --old-ref is checked.

Rows are compared as multisets (sorted on numerically normalized values), so a different tie order under a
non-unique ORDER BY is not a failure; row order is reported separately as a
note. A query that is missing, or that no fixture can exercise, fails the
run. Non-integer numeric fields are equal within 1e-6 relative;
integers (ids, counts) must match exactly. Any other
difference is a failure (exit 1).
"""

from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dbsql  # noqa: E402

FIXTURES = dbsql.FIXTURES
REL_TOL = 1e-6


def load_dataset(name: str) -> dict:
    if not FIXTURES.exists():
        sys.exit(f"{FIXTURES} not found; run scripts/perf/find_fixtures.py --dataset {name} ... first")
    doc = json.loads(FIXTURES.read_text())
    try:
        return doc["datasets"][name]
    except KeyError:
        sys.exit(f"dataset {name!r} not in {FIXTURES}; run find_fixtures.py first")


def git_show(ref: str, rel: str) -> str | None:
    p = subprocess.run(["git", "-C", str(dbsql.REPO), "show", f"{ref}:{rel}"],
                       capture_output=True, text=True)
    return p.stdout if p.returncode == 0 else None


def merge_base(ref: str) -> str:
    """The commit this branch forked from `ref` — the "old" side for parity
    and latency --sql-ref, so commits that landed on `ref` later don't count."""
    return subprocess.run(["git", "-C", str(dbsql.REPO), "merge-base", ref, "HEAD"],
                          capture_output=True, text=True, check=True).stdout.strip()


def changed_queries(ref: str) -> list[str]:
    """Query files this branch changed: diffed against the merge-base with
    `ref` (so commits that landed on `ref` after the branch was cut don't
    count), plus untracked new query files."""
    git = ["git", "-C", str(dbsql.REPO)]
    base = merge_base(ref)
    diffed = subprocess.run(git + ["diff", "--name-only", "--diff-filter=d", base, "--", "app/config/queries"],
                            capture_output=True, text=True, check=True).stdout.split()
    new = subprocess.run(git + ["ls-files", "--others", "--exclude-standard", "--", "app/config/queries"],
                         capture_output=True, text=True, check=True).stdout.split()
    return sorted({Path(f).stem for f in diffed + new if f.endswith(".sql")})


# Non-key parameters. day_type is fixed; year_month comes from the dataset's
# own as-of date (dataset_defaults) — the load-profile panels open on recent
# data, so a hardcoded month could miss a dataset's data year entirely.
# Override per run with --param name=value.
PARAM_DEFAULTS = {"day_type": "weekday"}


def dataset_defaults(profile: str, warehouse_id: str, ds: dict) -> dict[str, str]:
    """PARAM_DEFAULTS plus year_month = the month of the dataset's as_of_date."""
    sql = dbsql.render(
        "SELECT date_format(as_of_date, 'yyyy-MM') FROM {{catalog}}.{{schema}}.curated_demo_config",
        ds["catalog"], ds["schema"])
    r = dbsql.run(profile, warehouse_id, sql)
    return {**PARAM_DEFAULTS, **({"year_month": r.rows[0][0]} if r.rows and r.rows[0][0] else {})}


def param_sets(params: dict[str, str], entities: list[dict],
               overrides: dict[str, str] | None = None) -> list[tuple[str, dict]]:
    """(label, {param: value}) for every fixture entity that has every key the
    query needs. Deduplicated on the values."""
    fixed = {**PARAM_DEFAULTS, **(overrides or {})}  # callers pass dataset_defaults() in overrides
    keys = {p for p in params if p not in fixed}
    extra = {p: fixed[p] for p in params if p in fixed}
    if not keys:
        return [("(no key params)", extra)]
    out, seen = [], set()
    for e in entities:
        if all(e.get(p) for p in keys):
            vals = {**{p: e[p] for p in keys}, **extra}
            key = tuple(sorted(vals.items()))
            if key not in seen:
                seen.add(key)
                out.append((e["id"], vals))
    return out


def parse_params(pairs: list[str]) -> dict[str, str]:
    out = {}
    for p in pairs:
        k, sep, v = p.partition("=")
        if not sep:
            sys.exit(f"--param expects NAME=VALUE, got {p!r}")
        out[k] = v
    return out


def _num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


_INTLIKE = re.compile(r"^[+-]?\d+$")


def same(a, b) -> bool:
    if a == b:
        return True
    # Integers (BIGINT ids, counts, digit-only keys) must match exactly: past
    # 2**53 a float tolerance would call two different ids equal.
    if isinstance(a, str) and isinstance(b, str) and (_INTLIKE.match(a) or _INTLIKE.match(b)):
        return False
    fa, fb = _num(a), _num(b)
    if fa is None or fb is None:
        return False
    return abs(fa - fb) <= REL_TOL * max(abs(fa), abs(fb), 1e-12)


def _sort_key(row: list) -> list[tuple[int, str]]:
    """Pairing key, column by column: NULL < number < text, numbers rounded to
    5 significant digits (coarser than REL_TOL) so values `same()` treats as
    equal sort together. A value straddling a rounding boundary can still
    mis-pair — that shows up as a FAIL to inspect, never a false pass."""
    key = []
    for v in row:
        f = _num(v)
        key.append((0, "") if v is None else (1, f"{f:.5g}") if f is not None else (2, str(v)))
    return key


def rows_equal(a: list, b: list) -> bool:
    return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))


def diff(old: dbsql.Result, new: dbsql.Result) -> list[str]:
    if old.columns != new.columns:
        return [f"columns differ: old={old.columns} new={new.columns}"]
    if len(old.rows) != len(new.rows):
        return [f"row count differs: old={len(old.rows)} new={len(new.rows)}"]
    problems = []
    for i, (ro, rn) in enumerate(zip(sorted(old.rows, key=_sort_key), sorted(new.rows, key=_sort_key))):
        for c, vo, vn in zip(old.columns, ro, rn):
            if not same(vo, vn):
                problems.append(f"row {i} {c}: old={vo!r} new={vn!r}")
    return problems[:20]


def same_order(old: dbsql.Result, new: dbsql.Result) -> bool:
    return len(old.rows) == len(new.rows) and all(rows_equal(a, b) for a, b in zip(old.rows, new.rows))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", required=True)
    ap.add_argument("-p", "--profile", required=True)
    ap.add_argument("--warehouse-id", required=True)
    ap.add_argument("--old-ref", default="main")
    ap.add_argument("--queries", help="comma-separated query keys (default: changed vs --old-ref)")
    ap.add_argument("--report", help="write a JSON report here")
    ap.add_argument("--param", action="append", default=[], metavar="NAME=VALUE",
                    help=f"non-key parameter value (defaults: {PARAM_DEFAULTS})")
    a = ap.parse_args()
    cli_params = parse_params(a.param)

    ds = load_dataset(a.dataset)
    names = a.queries.split(",") if a.queries else changed_queries(a.old_ref)
    if not names:
        print(f"no query files differ from {a.old_ref}; nothing to compare")
        return 0
    overrides = {**dataset_defaults(a.profile, a.warehouse_id, ds), **cli_params}

    failures, report = 0, []
    base = merge_base(a.old_ref)
    for name in names:
        rel = f"app/config/queries/{name}.sql"
        old_sql = git_show(base, rel)
        new_path = dbsql.REPO / rel
        if not new_path.exists():
            # Deleted, renamed or misspelled: nothing was checked — that's a failure.
            print(f"FAIL {name}: not in the working tree")
            failures += 1
            continue
        if old_sql is None:
            # A brand-new query has no old version to compare against.
            print(f"NEW  {name}: not at {a.old_ref} (merge-base) — nothing to compare")
            continue
        new_sql = new_path.read_text()
        types = dbsql.declared_params(new_sql)
        if dbsql.declared_params(old_sql) != types:
            print(f"FAIL {name}: @param declarations differ between old and new")
            failures += 1
            continue
        old_r = dbsql.render(old_sql, ds["catalog"], ds["schema"])
        new_r = dbsql.render(new_sql, ds["catalog"], ds["schema"])
        sets = param_sets(types, ds["entities"], overrides)
        if not sets:
            print(f"FAIL {name}: no fixture entity has {sorted(types)} — add one (find_fixtures.sql)")
            failures += 1
            continue
        total_rows = 0
        for label, vals in sets:
            try:
                o = dbsql.run(a.profile, a.warehouse_id, old_r, vals, types)
                n = dbsql.run(a.profile, a.warehouse_id, new_r, vals, types)
            except dbsql.SqlError as e:
                # A query that fails to run is exactly what parity should catch:
                # record it and keep checking the rest.
                print(f"FAIL {name} [{label}] statement error: {e}")
                failures += 1
                report.append({"query": name, "fixture": label, "identical": False,
                               "problems": [f"statement error: {e}"]})
                continue
            problems = diff(o, n)
            ordered = not problems and same_order(o, n)
            order_note = "" if problems or ordered else " (same rows, different order)"
            status = "FAIL" if problems else "ok  "
            print(f"{status} {name} [{label}] rows={len(o.rows)}{order_note}")
            for p in problems:
                print(f"       {p}")
            failures += bool(problems)
            total_rows += len(o.rows)
            report.append({"query": name, "fixture": label, "rows": len(o.rows),
                           "identical": not problems, "same_order": ordered,
                           "problems": problems,
                           "old_statement_id": o.statement_id, "new_statement_id": n.statement_id})
        if total_rows == 0:
            # Identical-and-empty for every fixture proves nothing about the SQL.
            print(f"FAIL {name}: returned no rows for any fixture — not exercised")
            failures += 1

    if a.report:
        Path(a.report).write_text(json.dumps(
            {"dataset": a.dataset, "old_ref": a.old_ref, "checks": report}, indent=2) + "\n")
    print(f"\n{len(report)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
