# Databricks notebook source
# MAGIC %md
# MAGIC # Submit Feedback setup — `app_feedback`
# MAGIC
# MAGIC Creates the managed volume and the managed Delta table behind the app's
# MAGIC **Submit Feedback** button, in the demo's one schema. Viewer grants on that schema must not reach
# MAGIC feedback, so the table carries a ROW FILTER that only returns rows to the
# MAGIC app's service principal and the deployer (the feedback reviewer, who also
# MAGIC runs the sweep job). The app writes both as its service principal: the PNG to
# MAGIC `/Volumes/<catalog>/<schema>/app_feedback/<yyyy>/<mm>/<feedback_id>.png`,
# MAGIC then one row here (MERGE on `feedback_id`).
# MAGIC
# MAGIC Idempotent. Run once after `bundle deploy`.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("feedback_schema", "customer_360")
dbutils.widgets.text("app_name", "customer-360-for-utilities")
# Optional account group whose members may also read feedback (reviewers).
dbutils.widgets.text("reviewers_group", "")
dbutils.widgets.text("apply_data_asset_tags", "true")

import re

_SAFE = re.compile(r"^[a-zA-Z0-9_]+$")


def _check(value: str, label: str) -> str:
    if not _SAFE.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check(dbutils.widgets.get("feedback_schema").strip(), "feedback_schema")
fq_schema = f"{catalog}.{schema}"
fq = f"{fq_schema}.app_feedback"

# COMMAND ----------

spark.sql(f"CREATE SCHEMA IF NOT EXISTS {fq_schema}")
spark.sql(f"CREATE VOLUME IF NOT EXISTS {fq_schema}.app_feedback COMMENT 'Screenshots attached to app feedback, one PNG per submission.'")

# No `screenshot FILE` column: the FILE type is Beta and not enabled in every
# workspace ([UNSUPPORTED_FILE_TYPE]); `screenshot_path` points at the PNG in
# the volume above.
spark.sql(
    f"""
    CREATE TABLE IF NOT EXISTS {fq} (
      feedback_id     STRING    NOT NULL COMMENT 'Submission id, minted by the app when the dialog opens.',
      submitted_at    TIMESTAMP NOT NULL,
      actor_id        STRING    NOT NULL COMMENT 'The Apps proxy user id of the submitter.',
      user_email      STRING,
      message         STRING    NOT NULL,
      route           STRING             COMMENT 'App view and URL query when submitted.',
      app_context     VARIANT            COMMENT 'Selected entity, grain, layer, camera and filters when submitted.',
      app_version     STRING             COMMENT 'Git SHA of the app build.',
      screenshot_path STRING    NOT NULL,
      content_sha256  STRING    NOT NULL COMMENT 'SHA-256 of the stored PNG.'
    )
    USING DELTA
    CLUSTER BY (submitted_at)
    COMMENT 'One row per feedback submitted from the app, with its annotated screenshot. Kept 90 days.'
    """
)
print(f"Ensured {fq} and volume {fq_schema}.app_feedback")

# COMMAND ----------

# Row filter: feedback shares the schema with the data viewers can read, and a
# catalog- or schema-level SELECT would otherwise reach it. Only the app's
# service principal (writes + MERGE), the deployer (reviews, sweep job) and
# members of reviewers_group (if set; they also need SELECT) see rows.
from databricks.sdk import WorkspaceClient

_w = WorkspaceClient()
app_sp = _w.apps.get(dbutils.widgets.get("app_name").strip()).service_principal_client_id
deployer = _w.current_user.me().user_name
_principal = re.compile(r"^[A-Za-z0-9._@+-]+$")
readers = [p for p in (app_sp, deployer) if p]
assert readers and all(_principal.match(p) for p in readers), readers
in_list = ", ".join(f"'{p}'" for p in readers)
group = dbutils.widgets.get("reviewers_group").strip()
# Any account group name, except quotes and backslashes (it goes into SQL).
assert not re.search(r"['\"\\]", group), f"unsupported group name: {group!r}"
also = f" OR is_account_group_member('{group}')" if group else ""
filter_fn = f"{fq_schema}.app_feedback_reader"
spark.sql(
    f"CREATE OR REPLACE FUNCTION {filter_fn}() RETURNS BOOLEAN "
    f"COMMENT 'Row filter on app_feedback: rows are visible only to the app service principal, the deployer and the reviewers group.' "
    f"RETURN current_user() IN ({in_list}){also}"
)
spark.sql(f"ALTER TABLE {fq} SET ROW FILTER {filter_fn} ON ()")
print(f"Row filter {filter_fn} on {fq}: readers {readers}" + (f" + group {group!r}" if group else ""))

# COMMAND ----------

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
