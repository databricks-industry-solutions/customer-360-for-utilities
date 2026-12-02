# Databricks notebook source
# MAGIC %md
# MAGIC # Submit Feedback setup — `app_feedback`
# MAGIC
# MAGIC Creates the managed volume and the managed Delta table behind the app's
# MAGIC **Submit Feedback** button, in their own
# MAGIC `<schema>_feedback` schema so viewer grants on the main schema never reach
# MAGIC them. The app writes both as its service principal: the PNG to
# MAGIC `/Volumes/<catalog>/<schema>_feedback/app_feedback/<yyyy>/<mm>/<feedback_id>.png`,
# MAGIC then one row here (MERGE on `feedback_id`).
# MAGIC
# MAGIC Idempotent. Run once after `bundle deploy`.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("feedback_schema", "customer_360_feedback")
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

# `screenshot FILE EXTERNAL` points at the PNG in the volume above; it is not
# external storage. FILE is Beta; `screenshot_path` keeps the record usable
# without it.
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
      screenshot      FILE EXTERNAL,
      content_sha256  STRING    NOT NULL COMMENT 'SHA-256 of the stored PNG.'
    )
    USING DELTA
    CLUSTER BY (submitted_at)
    COMMENT 'One row per feedback submitted from the app, with its annotated screenshot. Kept 90 days.'
    """
)
print(f"Ensured {fq} and volume {fq_schema}.app_feedback")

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
