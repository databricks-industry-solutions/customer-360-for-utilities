# Databricks notebook source
# Lakebase sync. Runs after pipe_serving
# and serving_contract_assertions, as the job's run-as identity (the bundle
# deployer, who owns the Lakebase project).
#
# The synced tables are listed in serving_manifest.json, not in the bundle
# YAML: a synced table can't be created until its UC source view exists, and
# on a fresh target that view only exists after this job's pipe_serving has
# run. So this task:
#   1. creates every manifest table that doesn't exist yet, all bin-packed into
#      one sync pipeline (the first one creates it; the rest reuse it). Only a
#      table that creates the pipeline gets an initial load; a table added to
#      an existing pipeline stays OFFLINE until that pipeline's next update;
#   2. then starts one update of the pipeline — a SNAPSHOT reload of every
#      table in it — and waits for it to finish;
#   3. lists synced tables in the serving schema that the manifest no longer
#      has (retired versions; deleting them is a manual step).
# lakebase_post_sync then checks ONLINE, records the build, grants and indexes.

# COMMAND ----------

# MAGIC %pip install --quiet "databricks-sdk>=0.162"
# MAGIC %restart_python

# COMMAND ----------

import json
import os
import re
import time

from databricks.sdk import WorkspaceClient
from databricks.sdk.errors import BadRequest, NotFound
from databricks.sdk.service import postgres as pg

dbutils.widgets.text("catalog", "")
dbutils.widgets.text("schema", "")
dbutils.widgets.text("project", "")   # projects/<id>
dbutils.widgets.text("timeout_minutes", "60")

catalog = dbutils.widgets.get("catalog")
schema = dbutils.widgets.get("schema")
project = dbutils.widgets.get("project")
timeout_s = int(dbutils.widgets.get("timeout_minutes")) * 60
assert catalog and schema and project, "catalog, schema and project are required"

# One UC schema per demo: the synced tables live beside
# their sources in the main schema. The source MVs are named <name>_src so the
# synced table keeps the published <name> (UC schema == Postgres schema).
serving_schema = schema
SOURCE_SUFFIX = "_src"
branch = f"{project}/branches/production"


def load_manifest() -> list[dict]:
    here = os.getcwd()
    path = os.path.join(here, "serving_manifest.json")
    if not os.path.exists(path):
        nb = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
        path = "/Workspace" + os.path.dirname(nb) + "/serving_manifest.json"
    with open(path) as f:
        return json.load(f)["tables"]


tables = load_manifest()
w = WorkspaceClient()
deadline = time.time() + timeout_s
print(f"{len(tables)} manifest tables; serving schema {catalog}.{serving_schema}; branch {branch}")

# COMMAND ----------

def synced_name(t: str) -> str:
    return f"synced_tables/{catalog}.{serving_schema}.{t}"


def get_synced(t: str):
    try:
        return w.postgres.get_synced_table(name=synced_name(t))
    except NotFound:
        return None


def drop_v1_2_view(t: str) -> bool:
    """v1.2.0 kept the synced tables in their own schema, so its serving views
    took the names the synced tables take here. Drop such a view once its
    <name>_src replacement exists (the pipeline no longer builds it, but leaves
    it in place)."""
    rows = spark.sql(
        f"SELECT table_type FROM `{catalog}`.information_schema.tables "
        f"WHERE table_schema = '{schema}' AND table_name = '{t}'").collect()
    if not rows or rows[0].table_type != "MATERIALIZED_VIEW":
        return False
    if not spark.catalog.tableExists(f"`{catalog}`.`{schema}`.`{t}{SOURCE_SUFFIX}`"):
        return False
    print(f"dropping {t}: a v1.2.0 serving view, replaced by {t}{SOURCE_SUFFIX}")
    spark.sql(f"DROP MATERIALIZED VIEW `{catalog}`.`{schema}`.`{t}`")
    return True


existing, missing = {}, []
for t in tables:
    try:
        st = get_synced(t["name"])
    except BadRequest:
        # The name is taken by something that isn't a synced table.
        if not drop_v1_2_view(t["name"]):
            raise
        st = None
    if st is None:
        drop_v1_2_view(t["name"])  # a no-op unless a v1.2.0 view holds the name
    (missing.append(t) if st is None else existing.__setitem__(t["name"], st))

pipeline_ids = {st.status.pipeline_id for st in existing.values() if st.status and st.status.pipeline_id}
if len(pipeline_ids) > 1:
    # Tables are bin-packed into one pipeline; each is still refreshed below.
    print(f"WARNING: synced tables span {len(pipeline_ids)} sync pipelines: {sorted(pipeline_ids)}")
pipeline_id = sorted(pipeline_ids)[0] if pipeline_ids else None
print(f"existing: {sorted(existing)}; missing: {[t['name'] for t in missing]}; pipeline {pipeline_id}")

# COMMAND ----------

def wait_for_pipeline_id(t: str) -> str:
    while time.time() < deadline:
        st = get_synced(t)
        pid = st and st.status and st.status.pipeline_id
        if pid:
            return pid
        time.sleep(10)
    raise TimeoutError(f"{t}: no sync pipeline id after creation")


# 1. Create what's missing.
for t in missing:
    spec = pg.SyncedTableSyncedTableSpec(
        source_table_full_name=f"{catalog}.{schema}.{t['name']}{SOURCE_SUFFIX}",
        primary_key_columns=t["primary_key"],
        scheduling_policy=pg.SyncedTableSyncedTableSpecSyncedTableSchedulingPolicy.SNAPSHOT,
        branch=branch,
        postgres_database="databricks_postgres",
        create_database_objects_if_missing=True,
    )
    if pipeline_id:
        spec.existing_pipeline_id = pipeline_id
    else:
        spec.new_pipeline_spec = pg.NewPipelineSpec(storage_catalog=catalog, storage_schema=schema)
    print(f"creating {t['name']} ({'pipeline ' + pipeline_id if pipeline_id else 'new pipeline'})")
    w.postgres.create_synced_table(
        synced_table=pg.SyncedTable(spec=spec),
        synced_table_id=f"{catalog}.{serving_schema}.{t['name']}",
    )
    if not pipeline_id:
        pipeline_id = wait_for_pipeline_id(t["name"])
        print(f"sync pipeline {pipeline_id}")

assert pipeline_id, "no sync pipeline"
pipeline_ids.add(pipeline_id)

# COMMAND ----------

def wait_idle(pid: str) -> None:
    while time.time() < deadline:
        p = w.pipelines.get(pipeline_id=pid)
        active = [u for u in (p.latest_updates or [])
                  if str(getattr(u.state, "value", u.state)) not in ("COMPLETED", "FAILED", "CANCELED")]
        if not active:
            return
        print(f"waiting for running update(s): {[u.update_id for u in active]}")
        time.sleep(20)
    raise TimeoutError(f"pipeline {pid} still busy after {timeout_s}s")


def wait_update(pid: str, update_id: str) -> None:
    while time.time() < deadline:
        u = w.pipelines.get_update(pipeline_id=pid, update_id=update_id).update
        state = str(getattr(u.state, "value", u.state))
        if state == "COMPLETED":
            print(f"update {update_id} COMPLETED")
            return
        if state in ("FAILED", "CANCELED"):
            raise RuntimeError(f"sync update {update_id} {state}")
        time.sleep(20)
    raise TimeoutError(f"sync update {update_id} not done after {timeout_s}s")


# 2. One update loads every table: the new build into existing tables, and
# the first load of tables just added to the pipeline (only the table that
# created the pipeline loaded on creation — the others stay OFFLINE
# until this update). Wait out the creation load first: a
# pipeline runs one update at a time.
# A just-created table's load may not show in latest_updates yet, so a
# start can still collide with it: wait and try again. Every pipeline holding
# a manifest table is refreshed (normally one).
def refresh(pid: str) -> None:
    for attempt in range(10):
        wait_idle(pid)
        try:
            upd = w.pipelines.start_update(pipeline_id=pid)
            break
        except Exception as e:  # "update already in progress" and the like
            if attempt == 9 or time.time() > deadline:
                raise
            print(f"start_update on {pid} deferred ({e}); retrying")
            time.sleep(30)
    print(f"started sync update {upd.update_id} on {pid}")
    wait_update(pid, upd.update_id)


for pid in sorted(pipeline_ids):
    refresh(pid)

# COMMAND ----------

# 3. Retired versions still in the serving schema (information only).
listed = {t["name"] for t in tables}
# The main schema holds every other table too: only published serving names count.
present = {r.tableName for r in spark.sql(f"SHOW TABLES IN `{catalog}`.`{serving_schema}`").collect()
           if re.fullmatch(r"serving_[a-z0-9_]+_v[0-9]+", r.tableName)}
extra = sorted(present - listed)
if extra:
    print(f"NOTE: synced tables not in the manifest (retire them by hand): {extra}")
print("Lakebase sync OK")
