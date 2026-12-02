# Databricks notebook source
# MAGIC %md
# MAGIC # Submit Feedback sweep
# MAGIC
# MAGIC Daily:
# MAGIC 1. **Retention** — deletes rows older than `retention_days` (default 90)
# MAGIC    and their PNGs.
# MAGIC 2. **Operator deletes** — `delete_feedback_ids` (comma-separated) removes
# MAGIC    those submissions now. Run the job with this parameter set; the run
# MAGIC    history is the audit trail. Extend retention the same way, with
# MAGIC    `retention_days`.
# MAGIC 3. **Orphans** — deletes PNGs older than `orphan_min_age_hours` (default
# MAGIC    24) that no row points at (an
# MAGIC    upload whose insert failed and was never retried).
# MAGIC
# MAGIC Files go first, then rows: an interrupted run leaves a row without its
# MAGIC file, which the next run removes, never a file nothing references
# MAGIC for longer than a day.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("feedback_schema", "customer_360")
dbutils.widgets.text("retention_days", "90")
dbutils.widgets.text("delete_feedback_ids", "")
# Orphans younger than this are left alone: their insert may still be in
# flight or about to be retried. Lower it only for a drill.
dbutils.widgets.text("orphan_min_age_hours", "24")

import posixpath
import re
from datetime import datetime, timedelta, timezone

_SAFE = re.compile(r"^[a-zA-Z0-9_]+$")
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def _check(value: str, label: str) -> str:
    if not _SAFE.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check(dbutils.widgets.get("feedback_schema").strip(), "feedback_schema")
retention_days = int(dbutils.widgets.get("retention_days").strip())
if retention_days < 1:
    raise ValueError("retention_days must be >= 1")
orphan_min_age_hours = float(dbutils.widgets.get("orphan_min_age_hours").strip())
if orphan_min_age_hours < 0:
    raise ValueError("orphan_min_age_hours must be >= 0")
delete_ids = [x.strip() for x in dbutils.widgets.get("delete_feedback_ids").split(",") if x.strip()]
for x in delete_ids:
    if not _UUID.match(x):
        raise ValueError(f"Invalid feedback id: {x!r}")

fq = f"{catalog}.{schema}.app_feedback"
volume_root = f"/Volumes/{catalog}/{schema}/app_feedback"

# The row filter (04_feedback_setup.py) shows rows only to the app's service
# principal, whoever ran the setup and the reviewers group. Anyone else reads an empty table, and
# the orphan pass below would then delete every screenshot: stop instead.
_reader_fn = f"{catalog}.{schema}.app_feedback_reader"
try:
    _can_read = spark.sql(f"SELECT {_reader_fn}() AS ok").first().ok
except Exception as e:
    # Only a table set up before the row filter has no reader function.
    if "UNRESOLVED_ROUTINE" not in str(e) and "ROUTINE_NOT_FOUND" not in str(e):
        raise
    _can_read = True
if not _can_read:
    raise PermissionError(
        f"{spark.sql('SELECT current_user() AS u').first().u} is not a reader of {fq}'s row filter: "
        "run this job as the app_feedback_setup deployer (or re-run that setup as this user).")

# COMMAND ----------


def _delete_file(path: str) -> None:
    # Only ever delete inside this schema's feedback volume: the path comes from
    # a table row, so never trust it to point anywhere else. A path outside it
    # is skipped (its row is still deleted), so one bad row can't stop the sweep.
    norm = posixpath.normpath((path or "").removeprefix("dbfs:"))
    if not norm.lower().startswith(volume_root.lower() + "/"):
        print(f"WARNING: not deleting {path!r}: outside {volume_root}")
        return
    try:
        dbutils.fs.rm(norm)
    except Exception as e:  # already gone
        if "FileNotFound" not in str(e) and "does not exist" not in str(e):
            raise


# Ids travel as one comma-joined STRING parameter (split in SQL): binding an
# empty Python list gives an untyped array, which the scheduled run (no ids)
# would trip over.
expired = spark.sql(
    f"SELECT feedback_id, screenshot_path FROM {fq} WHERE submitted_at < current_timestamp() - make_interval(0, 0, 0, :d) "
    f"OR array_contains(split(:ids, ','), feedback_id)",
    args={"d": retention_days, "ids": ",".join(delete_ids)},
).collect()
for row in expired:
    _delete_file(row.screenshot_path)
if expired:
    spark.sql(
        f"DELETE FROM {fq} WHERE array_contains(split(:ids, ','), feedback_id)",
        args={"ids": ",".join(r.feedback_id for r in expired)},
    )
print(f"Deleted {len(expired)} submissions (retention {retention_days} d, {len(delete_ids)} requested by id).")

# COMMAND ----------

# Matched on the feedback_id in the file name, not the path string: listing
# can spell the volume path differently (dbfs: prefix, lower-cased names).
referenced = {r.feedback_id.lower() for r in spark.sql(f"SELECT feedback_id FROM {fq}").collect()}
cutoff_ms = (datetime.now(timezone.utc) - timedelta(hours=orphan_min_age_hours)).timestamp() * 1000


def _walk(path: str):
    try:
        entries = dbutils.fs.ls(path)
    except Exception:
        return
    for e in entries:
        if e.isDir():
            yield from _walk(e.path)
        else:
            yield e


orphans = 0
for f in _walk(volume_root):
    local = f.path.removeprefix("dbfs:")
    stem = f.name.removesuffix(".png").lower()
    if f.name.endswith(".png") and stem not in referenced and f.modificationTime < cutoff_ms:
        _delete_file(local)
        orphans += 1
print(f"Deleted {orphans} orphaned screenshots.")
