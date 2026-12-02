# Databricks notebook source
# MAGIC %md
# MAGIC # focus_set setup — `app_focus_set`
# MAGIC
# MAGIC Creates the **focus set** carrier table that backs the executive map's
# MAGIC cohort scoping ("Ask the map", filter/lasso selections). One row per
# MAGIC (session, customer); the table is discriminated by `session_id` (a
# MAGIC per-load client session key, NOT the Genie conversationId) so every browser
# MAGIC session has its own isolated cohort in a single shared table.
# MAGIC
# MAGIC Intentional convention divergences:
# MAGIC - Hard rule #12 ("runtime state not in UC"): this is session/runtime-ish
# MAGIC   state, but Genie can only reach a UC table (it runs on the SQL warehouse
# MAGIC   over UC, not Lakebase). Mitigated by short TTL (`03_focus_set_ttl.py`).
# MAGIC - Hard rule #14 ("SDP for all data processing"): `focus_set` is written
# MAGIC   transactionally per session by the app, not by a pipeline — SDP cannot
# MAGIC   express per-session upserts. Legitimate operational exception.
# MAGIC
# MAGIC Idempotent (`CREATE TABLE IF NOT EXISTS`). Run once after `bundle deploy`.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("app_schema", "customer_360")
dbutils.widgets.text("apply_data_asset_tags", "true")

import re

_SAFE = re.compile(r"^[a-zA-Z0-9_]+$")


def _check(value: str, label: str) -> str:
    if not _SAFE.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check(dbutils.widgets.get("catalog").strip(), "catalog")
app_schema = _check(dbutils.widgets.get("app_schema").strip(), "app_schema")
fq = f"{catalog}.{app_schema}.app_focus_set"
print(f"Target table: {fq}")

# COMMAND ----------

spark.sql(
    f"""
    CREATE TABLE IF NOT EXISTS {fq} (
      session_id  STRING    NOT NULL,
      customer_id BIGINT    NOT NULL,
      created_at  TIMESTAMP,
      premise_id  BIGINT
    )
    USING DELTA
    CLUSTER BY (session_id)
    """
)
print(f"Ensured {fq}")

# COMMAND ----------

# Table already deployed before premise_id existed — idempotent add for
# upgrade-in-place. Existing rows are ephemeral/TTL-swept, so no back-fill.
# `ADD COLUMN IF NOT EXISTS` isn't supported on all SQL warehouse versions, so
# the idempotency check happens here in Python instead.
existing_cols = {row.col_name for row in spark.sql(f"DESCRIBE TABLE {fq}").collect()}
if "premise_id" not in existing_cols:
    spark.sql(
        f"""
        ALTER TABLE {fq} ADD COLUMN
        premise_id BIGINT
        """
    )
    print("Added premise_id column.")
else:
    print("premise_id column already present.")

# Grain-aware focus contract: grain and subject_key identify which
# viewing grain and natural-key entity defined this cohort. Both nullable so
# legacy rows (written before this migration) remain valid.
if "grain" not in existing_cols:
    spark.sql(
        f"""
        ALTER TABLE {fq} ADD COLUMN
        grain STRING
        """
    )
    print("Added grain column.")
else:
    print("grain column already present.")

if "subject_key" not in existing_cols:
    spark.sql(
        f"""
        ALTER TABLE {fq} ADD COLUMN
        subject_key STRING
        """
    )
    print("Added subject_key column.")
else:
    print("subject_key column already present.")

# COMMAND ----------

# Comments are applied on every run: CREATE TABLE IF NOT EXISTS and the
# guarded ADD COLUMNs leave an existing table's comments as they were. The
# Genie space joins this table (its FOCUS COHORT instructions), so keep the
# session_id and premise_id meanings.
TABLE_COMMENT = (
    "One row per customer, or customer and premise, in a map session's focus "
    "group. Short-lived: the app_focus_set_ttl job sweeps old rows."
)
COLUMN_COMMENTS = {
    "session_id": "The browser session the focus group belongs to, one group per session. Not the Genie conversation id.",
    "customer_id": "A customer in the focus group.",
    "created_at": "When the row was written; the TTL sweep deletes rows older than its retention.",
    "premise_id": "Set for a spatial selection (hex, box, lasso): the row covers only this premise. NULL = all of the customer's premises.",
    "grain": "Grain that defined the focus group: customer | account | premise. NULL for rows written before grains were recorded.",
    "subject_key": "'<grain>:<number>' of the entity that defined the focus group, e.g. a customer or premise number. NULL for older rows.",
}
# Only the ones that differ: each is a metadata commit, and the app writes to
# this table all the time (a concurrent commit can fail its write).
try:
    _current_table = spark.sql(f"DESCRIBE TABLE EXTENDED {fq}").filter("col_name = 'Comment'").collect()
    _current_cols = {f.name: (f.metadata or {}).get("comment") for f in spark.table(fq).schema.fields}
    _changed = 0
    if not _current_table or _current_table[0]["data_type"] != TABLE_COMMENT:
        spark.sql(f"COMMENT ON TABLE {fq} IS '{TABLE_COMMENT.replace(chr(39), chr(39) * 2)}'")
        _changed += 1
    for col, text in COLUMN_COMMENTS.items():
        if col in _current_cols and _current_cols[col] != text:
            spark.sql(f"COMMENT ON COLUMN {fq}.`{col}` IS '{text.replace(chr(39), chr(39) * 2)}'")
            _changed += 1
    print(f"Comments: {_changed} updated.")
except Exception as e:  # never fail setup over a comment (e.g. a concurrent app write)
    print(f"WARNING: comments not updated: {e}")

# COMMAND ----------

# Resource tags (hard rule #13). Schemas use properties (DAB), tables use TAGS.
# Skipped when apply_data_asset_tags=false (a governed tag policy would reject
# these values) — same switch as the curated/ML table_comments notebooks.
if dbutils.widgets.get("apply_data_asset_tags").strip().lower() == "true":
    for key, value in (
        ("managed_by", "databricks-demos"),
        ("area", "demos"),
        ("dir_name", "customer_360"),
    ):
        spark.sql(f"ALTER TABLE {fq} SET TAGS ('{key}' = '{value}')")
    print("Tags applied.")
else:
    print("apply_data_asset_tags=false — skipping UC tags.")
