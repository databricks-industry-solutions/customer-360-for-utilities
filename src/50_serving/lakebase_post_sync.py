# Databricks notebook source
# Lakebase post-sync gate. Runs as the
# job's run-as identity — the bundle deployer, who created the project and the
# synced tables (owned in Postgres by the sync service's databricks_writer_<n>
# role) and can grant on them. lakebase_sync has already waited for the sync
# update to complete, so the data is Databricks' job; this task finishes the
# setup around it and fails the job unless every step passes:
#   1. every synced table is ONLINE;
#   2. the sync-state marker (lakebase_sync_state): the build now in Lakebase
#      (serving_build's one row), which the map territory follows;
#   3. app SP grants: USAGE on the serving schema + SELECT on its tables (the
#      marker included). Re-applied every run so newly added synced tables
#      are covered;
#   4. CREATE EXTENSION IF NOT EXISTS pg_trgm (search);
#   5. the manifest's indexes (serving_manifest.json), CREATE INDEX IF
#      NOT EXISTS — a SNAPSHOT reload rebuilds existing ones itself.
# Tables come from serving_manifest.json. Identifiers come from bundle
# variables and the manifest, never user input; they are checked and quoted.
# COMMAND ----------

# MAGIC %pip install --quiet "databricks-sdk>=0.162" "psycopg[binary]>=3.2"
# MAGIC %restart_python

# COMMAND ----------

import hashlib
import json
import os
import re
import time

import psycopg
from psycopg import sql
from databricks.sdk import WorkspaceClient

dbutils.widgets.text("catalog", "")
dbutils.widgets.text("schema", "")
dbutils.widgets.text("project", "")       # projects/<id>
dbutils.widgets.text("app_name", "")
dbutils.widgets.text("timeout_minutes", "45")

catalog = dbutils.widgets.get("catalog")
schema = dbutils.widgets.get("schema")
project = dbutils.widgets.get("project")
app_name = dbutils.widgets.get("app_name")
timeout_s = int(dbutils.widgets.get("timeout_minutes")) * 60
assert catalog and schema and project and app_name, "all parameters are required"


def load_manifest() -> list[dict]:
    path = os.path.join(os.getcwd(), "serving_manifest.json")
    if not os.path.exists(path):
        nb = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
        path = "/Workspace" + os.path.dirname(nb) + "/serving_manifest.json"
    with open(path) as f:
        return json.load(f)["tables"]


IDENT = re.compile(r"^[a-z_][a-z0-9_]*$")
TRGM = "gin_trgm_ops"
manifest = load_manifest()
tables = [t["name"] for t in manifest]
for t in manifest:
    assert IDENT.match(t["name"]), t["name"]
    for cols in t["indexes"]:
        for c in cols:
            col, _, order = c.partition(" ")
            assert IDENT.match(col) and order in ("", "DESC", "ASC", TRGM), f"{t['name']}: bad index element {c!r}"
        # A trigram index is GIN over gin_trgm_ops elements only.
        trgm = [c.endswith(" " + TRGM) for c in cols]
        assert all(trgm) or not any(trgm), f"{t['name']}: mixed gin_trgm_ops index {cols!r}"

serving_schema = schema                       # one UC schema per demo; UC schema == Postgres schema
branch = f"{project}/branches/production"
w = WorkspaceClient()

# COMMAND ----------

# 1. Every synced table ONLINE.
DONE_STATES = {"SYNCED_TABLE_ONLINE", "SYNCED_TABLE_ONLINE_NO_PENDING_UPDATE", "SYNCED_TABLE_ONLINE_CONTINUOUS_UPDATE"}
deadline = time.time() + timeout_s
pending = set(tables)
while pending:
    for t in sorted(pending):
        st = w.postgres.get_synced_table(name=f"synced_tables/{catalog}.{serving_schema}.{t}")
        raw = getattr(st.status, "detailed_state", None)
        state = str(getattr(raw, "value", raw) or "")
        print(f"{t}: {state}")
        # FAILED first: SYNCED_TABLE_ONLINE_PIPELINE_FAILED still serves the
        # previous snapshot. Only settled ONLINE states pass; ONLINE_TRIGGERED_UPDATE
        # / ONLINE_UPDATING_PIPELINE_RESOURCES still hold the old snapshot.
        if "FAILED" in state:
            raise RuntimeError(f"synced table {t} is {state}: {getattr(st.status, 'message', '')}")
        elif state in DONE_STATES:
            pending.discard(t)
    if pending:
        if time.time() > deadline:
            raise TimeoutError(f"not ONLINE after {timeout_s}s: {sorted(pending)}")
        time.sleep(20)

# COMMAND ----------

def is_read_write(ep) -> bool:
    t = (ep.status and ep.status.endpoint_type) or (ep.spec and ep.spec.endpoint_type)
    return str(getattr(t, "value", t)) == "ENDPOINT_TYPE_READ_WRITE"


# The branch's one read-write endpoint: the marker write needs it, and a read
# replica may be listed first.
endpoint = next((ep for ep in w.postgres.list_endpoints(parent=branch) if is_read_write(ep)), None)
assert endpoint, f"no read-write endpoint on {branch}"
host = endpoint.status.hosts.host
cred = w.postgres.generate_database_credential(endpoint=endpoint.name)
user = w.current_user.me().user_name
app_sp = w.apps.get(app_name).service_principal_client_id
print(f"endpoint {endpoint.name} host {host} as {user}; app SP {app_sp}")

conn = psycopg.connect(host=host, dbname="databricks_postgres", user=user,
                       password=cred.token, sslmode="require", autocommit=True)

# COMMAND ----------

# 2. The sync-state marker (lakebase_sync_state, one row): the build every
# serving table now holds — they all cross-join serving_build, and the sync
# update lakebase_sync waited on reloaded them all. The map territory
# (app/server/mapTerritory.ts) builds its payload for this version, from the
# serving_map_* tables, so those are checked to hold it first: if
# serving_build moved on after the sync (another run refreshed it), the
# marker keeps the previous build instead of naming one the map can't load.
# Written before the grant and index steps, so their failures fail the job
# but can't hold the build back; the grants (step 3) cover the table.
# built_at goes as epoch ms: a Spark timestamp arrives as a naive datetime in
# the session time zone, which Postgres would read in its own.
failures = []
build = spark.sql(
    f"SELECT source_version AS v, unix_millis(built_at) AS ms FROM `{catalog}`.`{schema}`.serving_build"
).collect()
MARKER = sql.Identifier(serving_schema, "lakebase_sync_state")
if len(build) != 1:
    failures.append(f"serving_build has {len(build)} rows, expected 1")
else:
    v, ms = build[0].v, build[0].ms
    map_tables = [t["name"] for t in manifest if t["name"].startswith("serving_map_")]
    with conn.cursor() as cur:
        for name in map_tables:
            cur.execute(sql.SQL("SELECT COUNT(*), COUNT(*) FILTER (WHERE source_version IS DISTINCT FROM %s) FROM {}").format(
                sql.Identifier(serving_schema, name)), (v,))
            n, other = cur.fetchone()
            # The premise table is never empty; the others can be (no
            # active outages), but never hold another build.
            if other > 0 or (n == 0 and name == "serving_map_premise_v1"):
                failures.append(f"{name} in Lakebase doesn't hold build {v} ({n} rows, {other} of another build; "
                                f"serving_build changed after the sync?); marker not updated — re-run lakebase_refresh")
if not failures:
    try:
        # One transaction: a failed upsert can't leave an empty marker table.
        with conn.transaction(), conn.cursor() as cur:
            cur.execute(sql.SQL(
                "CREATE TABLE IF NOT EXISTS {} (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), "
                "source_version text NOT NULL, built_at timestamptz NOT NULL, confirmed_at timestamptz NOT NULL)").format(MARKER))
            cur.execute(sql.SQL(
                "INSERT INTO {} (singleton, source_version, built_at, confirmed_at) VALUES (true, %s, timestamptz 'epoch' + %s * interval '1 millisecond', now()) "
                "ON CONFLICT (singleton) DO UPDATE SET source_version = EXCLUDED.source_version, "
                "built_at = EXCLUDED.built_at, confirmed_at = EXCLUDED.confirmed_at").format(MARKER), (v, ms))
            # (lakebase_refresh runs one at a time — max_concurrent_runs: 1 —
            # so no older run can land after a newer one.)
            cur.execute(sql.SQL("SELECT source_version, built_at FROM {}").format(MARKER))
            print("sync-state marker:", cur.fetchone())
    except psycopg.errors.InsufficientPrivilege as e:
        # Either the run-as identity can't create tables in the serving schema,
        # or the table belongs to whoever ran post-sync first.
        failures.append(f"sync-state marker: {e} — the run-as identity needs CREATE on {serving_schema}; if "
                        f"lakebase_sync_state already exists under another role, drop it as that role and re-run lakebase_refresh")
    except Exception as e:
        failures.append(f"sync-state marker: {e}")

# COMMAND ----------

# 3. Grants for the app SP, right after the marker and before the index
# builds, so the app can read the marker and any new table at once. Its
# Postgres role exists once the app has the postgres resource and has been
# deployed.
with conn.cursor() as cur:
    cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (app_sp,))
    if cur.fetchone() is None:
        # The SP's Postgres role only exists once the app has been deployed
        # with its postgres resource. On a fresh target customer_360_job runs
        # before the app's first deploy (README Quickstart) — that one case is
        # a warning, re-run lakebase_refresh after starting the app. Anything
        # else (renamed/recreated app, lost resource) fails the gate: the app
        # would have no read access.
        never_deployed = getattr(w.apps.get(app_name), "active_deployment", None) is None
        msg = f"app SP role {app_sp} not found in Postgres — grants NOT applied"
        if never_deployed:
            print(f"WARNING: {msg}. The app has never been deployed: start it, then run lakebase_refresh.")
        else:
            failures.append(f"{msg}, but app {app_name} is deployed: check its postgres resource")
    else:
        s, r = sql.Identifier(serving_schema), sql.Identifier(app_sp)
        cur.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(s, r))
        cur.execute(sql.SQL("GRANT SELECT ON ALL TABLES IN SCHEMA {} TO {}").format(s, r))
        # No ALTER DEFAULT PRIVILEGES: it only covers tables the grantor creates,
        # and the sync service's databricks_writer_<n> role creates synced
        # tables. Grants survive a Snapshot reload; this step
        # re-grants every run for new tables.
        print(f"granted USAGE/SELECT on {serving_schema} to {app_sp}")

# COMMAND ----------

def index_name(table: str, cols: list[str]) -> str:
    # Direction is part of the name: (a, b) and (a, b DESC) are different indexes.
    suffix = {" DESC": "_desc", " " + TRGM: "_trgm"}
    name = f"{table}__{'_'.join(c.split(' ')[0] + next((v for k, v in suffix.items() if c.endswith(k)), '') for c in cols)}"
    # Postgres truncates identifiers at 63 bytes; keep a readable prefix + hash.
    return name if len(name) <= 63 else f"{name[:54]}_{hashlib.md5(name.encode()).hexdigest()[:8]}"


# 4. pg_trgm (the search index's operator class), then 5. indexes (after
# ONLINE: an index build blocks sync writes).
with conn.cursor() as cur:
    cur.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
    cur.execute("SELECT extversion FROM pg_extension WHERE extname = 'pg_trgm'")
    print("pg_trgm", cur.fetchone()[0])
    for t in manifest:
        for cols in t["indexes"]:
            gin = cols[0].endswith(" " + TRGM)
            elems = sql.SQL(", ").join(
                sql.SQL("{} {}").format(sql.Identifier(c.split(" ")[0]), sql.SQL(c.partition(" ")[2] or "ASC"))
                for c in cols
            )
            cur.execute(sql.SQL("CREATE INDEX IF NOT EXISTS {} ON {}.{} USING {} ({})").format(
                sql.Identifier(index_name(t["name"], cols)), sql.Identifier(serving_schema),
                sql.Identifier(t["name"]), sql.SQL("gin" if gin else "btree"), elems))
            print(f"index {t['name']} ({', '.join(cols)})")

conn.close()

if failures:
    raise RuntimeError("Lakebase post-sync failed:\n  " + "\n  ".join(failures))
print("Lakebase post-sync OK")
