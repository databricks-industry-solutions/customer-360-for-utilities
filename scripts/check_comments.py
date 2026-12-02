#!/usr/bin/env python3
"""Lint the UC comments on every table, view and metric view in a schema.

Checks the UC comment style guide. Reads information_schema
(read only) and reports, per object:

- table comment missing, or longer than 200 characters;
- a table without "One row per …" (metric views and the objects in
  NO_FIXED_GRAIN describe their result instead);
- a comment that restates what the name, data type or FK constraints already
  say ("Customer dimension", "BIGINT key", "join via …", "FK: …", hashing);
- a column comment that only repeats the column name ("Customer number.");
- a column whose name says it carries a coded or derived value (flags,
  bands, scores, statuses, types, percentages, …) with no comment;
- a column comment longer than 200 characters.

Truthfulness (does "One row per customer" hold?) is the reviewer's job; the
contract assertions check the grains that matter.

  scripts/check_comments.py -p <profile> --warehouse-id <id> --catalog <c> --schema <s>
      [--schema <s>_feedback] [--json out.json]

Exits 1 on any finding.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "perf"))
import dbsql  # noqa: E402

TABLE_MAX = 200
COLUMN_MAX = 200

# Pipeline internals and logs, never read by people.
SKIP_TABLE = re.compile(r"^(__materialization_|event_log_)")

# Objects whose rows are not one fixed entity: say what they hold instead.
NO_FIXED_GRAIN: set[str] = {"serving_build", "serving_demo_config_v1_src", "serving_demo_config_v1", "curated_demo_config"}

# Phrases that restate the name, the type, the join path or the mechanics.
RESTATES = [
    (re.compile(r"\b(dimension|fact table|bridge table|materiali[sz]ed view|streaming table|lookup table)\b", re.I), "names the object kind"),
    (re.compile(r"\b(BIGINT|STRING|INT|INTEGER|DOUBLE|DECIMAL|BOOLEAN|TIMESTAMP|ARRAY|STRUCT)\b"), "states the data type"),
    (re.compile(r"\b(FK|foreign key|primary key|surrogate)\b|\bjoin(s|ed)? (via|on|to)\b|->\s*\w+|→\s*`?\w+_\w+", re.I), "states a key or join path"),
    (re.compile(r"\b(xxhash\w*|hash(ed)? of the|md5)\b", re.I), "describes key hashing"),
    (re.compile(r"\bSCD\b|\bAUTO CDC\b|\bSTORED AS\b", re.I), "describes the build mechanics"),
]

# Column names that carry a coded or derived value: these need a comment.
NEEDS_COMMENT = re.compile(
    r"(_flag|_band|_score|_status|_type|_class|_code|_category|_bucket|_tier|_pct|_rate|_ratio|_segment|_method|_level|_reason)$"
    r"|^(is|has)_"
)

STOP = {"a", "an", "the", "of", "for", "in", "on", "as", "to", "and", "or", "is", "this", "its", "per", "id", "value"}


def words(s: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", s.lower()) if w not in STOP}


def restates_name(column: str, comment: str) -> bool:
    """The comment says nothing the column name doesn't ("Customer number.")."""
    c = words(comment)
    return bool(c) and c <= words(column.replace("_", " "))


def lint(rows_t, rows_c) -> list[dict]:
    out: list[dict] = []

    def add(schema, table, column, rule, text):
        out.append({"object": f"{schema}.{table}" + (f".{column}" if column else ""), "rule": rule, "comment": text})

    kinds = {}
    for schema, table, kind, comment in rows_t:
        if SKIP_TABLE.match(table):
            continue
        kinds[(schema, table)] = kind
        c = (comment or "").strip()
        if not c:
            add(schema, table, None, "table comment missing", c)
            continue
        if len(c) > TABLE_MAX:
            add(schema, table, None, f"table comment over {TABLE_MAX} chars ({len(c)})", c)
        if kind != "METRIC_VIEW" and table not in NO_FIXED_GRAIN and not re.search(r"\bone row per\b", c, re.I):
            add(schema, table, None, 'no "One row per …" grain', c)
        for rx, why in RESTATES:
            if rx.search(c):
                add(schema, table, None, f"table comment {why}", c)

    for schema, table, column, comment in rows_c:
        if (schema, table) not in kinds:
            continue
        c = (comment or "").strip()
        if column.startswith("_"):
            continue  # pipeline bookkeeping (_ingested_at)
        if not c:
            if kinds[(schema, table)] == "METRIC_VIEW" or NEEDS_COMMENT.search(column):
                add(schema, table, column, "coded or derived column without a comment", c)
            continue
        if len(c) > COLUMN_MAX:
            add(schema, table, column, f"column comment over {COLUMN_MAX} chars ({len(c)})", c)
        if restates_name(column, c):
            add(schema, table, column, "column comment only repeats the name", c)
        for rx, why in RESTATES:
            if rx.search(c):
                add(schema, table, column, f"column comment {why}", c)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-p", "--profile", required=True)
    ap.add_argument("--warehouse-id", required=True)
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--schema", action="append", required=True)
    ap.add_argument("--json", help="write the findings here")
    a = ap.parse_args()

    tables = dbsql.run(
        a.profile, a.warehouse_id,
        "SELECT table_schema, table_name, table_type, comment FROM system.information_schema.tables "
        "WHERE table_catalog = :c AND array_contains(split(:s, ','), table_schema) AND table_type <> 'FOREIGN'",
        {"c": a.catalog, "s": ",".join(a.schema)},
    ).rows
    columns = dbsql.run(
        a.profile, a.warehouse_id,
        "SELECT table_schema, table_name, column_name, comment FROM system.information_schema.columns "
        "WHERE table_catalog = :c AND array_contains(split(:s, ','), table_schema)",
        {"c": a.catalog, "s": ",".join(a.schema)},
    ).rows
    findings = lint(tables, columns)

    by_rule = defaultdict(int)
    for f in findings:
        by_rule[f["rule"].split(" (")[0]] += 1
    for f in findings:
        print(f"{f['object']}: {f['rule']}" + (f" — {f['comment'][:120]!r}" if f["comment"] else ""))
    n_obj = sum(1 for t in tables if not SKIP_TABLE.match(t[1]))
    print(f"\n{len(findings)} findings over {n_obj} objects", file=sys.stderr)
    for rule, n in sorted(by_rule.items(), key=lambda x: -x[1]):
        print(f"  {n:5d}  {rule}", file=sys.stderr)
    if a.json:
        Path(a.json).write_text(json.dumps({"findings": findings, "by_rule": by_rule}, indent=2) + "\n")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
