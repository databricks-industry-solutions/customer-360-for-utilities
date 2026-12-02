#!/usr/bin/env python3
"""Pick fixture entities for one dataset and write them to test_entities.json.

    python3 scripts/perf/find_fixtures.py --dataset mydata -p <profile> \\
        --catalog <catalog> --schema <schema> --warehouse-id <id>

Adds or replaces `datasets.<name>` in app/tests/fixtures/test_entities.json,
leaving other datasets alone. Categories and the selection rules live in
find_fixtures.sql. Playwright, latency.py and parity.py
read the file; they are correctness fixtures, not a load test.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dbsql  # noqa: E402

FIXTURES = dbsql.FIXTURES
REQUIRED = {
    "plain_residential", "vacant_premise", "multi_site_chain", "commercial_parent", "landlord_portfolio",
    "sub_metered", "mover", "bills_at_prior_premise", "active_outage",
    "pv_detected", "ev_detected", "owner_pays_portfolio", "owner_occupied_owner",
}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", required=True, help="dataset label, e.g. mydata")
    ap.add_argument("-p", "--profile", required=True)
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--schema", required=True)
    ap.add_argument("--warehouse-id", required=True)
    a = ap.parse_args()

    sql = dbsql.render((Path(__file__).parent / "find_fixtures.sql").read_text(), a.catalog, a.schema)
    res = dbsql.run(a.profile, a.warehouse_id, sql, timeout_s=900)
    entities = [dict(zip(res.columns, r)) for r in res.rows]
    for i, e in enumerate(entities):
        e["id"] = f"{e['category']}_{sum(1 for x in entities[:i] if x['category'] == e['category']) + 1}"
        for k in list(e):
            if e[k] is None:
                del e[k]

    missing = REQUIRED - {e["category"] for e in entities}
    if missing:
        print(f"WARNING: no entity found for: {', '.join(sorted(missing))}", file=sys.stderr)

    doc = json.loads(FIXTURES.read_text()) if FIXTURES.exists() else {}
    doc.setdefault(
        "_doc",
        "Fixture entities per dataset. Regenerate with "
        "scripts/perf/find_fixtures.py; do not hand-edit keys.",
    )
    doc.setdefault("datasets", {})[a.dataset] = {
        "catalog": a.catalog,
        "schema": a.schema,
        "generated_at": dt.date.today().isoformat(),
        "entities": [{"id": e.pop("id"), **e} for e in entities],
    }
    FIXTURES.parent.mkdir(parents=True, exist_ok=True)
    FIXTURES.write_text(json.dumps(doc, indent=2) + "\n")
    print(f"{a.dataset}: {len(entities)} entities -> {FIXTURES.relative_to(dbsql.REPO)}")
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
