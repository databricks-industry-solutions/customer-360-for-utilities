# Databricks notebook source
# MAGIC %md
# MAGIC # Table & column comments + UC tags — ml_pv_* tables

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "customer_360")
# "false" on a governed workspace whose UC tag policy rejects our tag values
#. When false, all COMMENT ON TABLE/COLUMN still applies; only
# the `demo` UC tag below is skipped. Mirrors databricks.yml data_asset_tags.
dbutils.widgets.text("apply_data_asset_tags", "true")

import re

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def _check_id(value, label):
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check_id(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check_id(dbutils.widgets.get("schema").strip(), "schema")
APPLY_TAGS = dbutils.widgets.get("apply_data_asset_tags").strip().lower() == "true"

spark.sql(f"USE CATALOG `{catalog}`")
spark.sql(f"USE SCHEMA `{schema}`")

# COMMAND ----------

# The label comes from raw_der_customer.has_pv (a proxy for the
# interconnection register) and scoring never reads it. Use case: flag
# consumption consistent with unregistered rooftop solar for interconnection
# record validation. The training snapshot lets SQL and Genie query the
# exact rows the model saw; the app's customer drawer reads the predictions.
TABLE_COMMENTS = {
    "ml_pv_detection_features": (
        "One row per customer: a year of daily-meter features (delivered "
        "energy only) for spotting rooftop solar missing from the "
        "interconnection register. has_pv_label is for training only.",
        {
            "customer_id":                    "",
            "customer_class":                 "Residential | Commercial.",
            "income_band":                    "Household income band (ACS-based), under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k.",
            "household_size":                 "Household size (ACS-based).",
            "peer_building_subtype":          "Building type of the premise, for peer comparison.",
            "peer_sqft_band":                 "Floor-area band of the premise, for peer comparison.",
            "tenure":                         "own | rent; renters rarely have rooftop PV.",
            "avg_daily_kwh":                  "Mean daily kWh delivered over 2018.",
            "std_daily_kwh":                  "Day-to-day standard deviation of total kWh.",
            "median_daily_kwh":               "Median daily total kWh.",
            "max_daily_kwh":                  "Max daily total kWh observed.",
            "coef_of_variation":              "std_daily_kwh / avg_daily_kwh. Higher = more irregular consumption.",
            "avg_midday_kwh":                 "Mean of daily 10:00-14:00 delivered kWh — sags toward zero on a PV premise.",
            "midday_to_daily_ratio":          "avg_midday_kwh / avg_daily_kwh. ~0.21 baseline (5 of 24 hrs); PV pushes it toward 0.",
            "avg_min_hour_kwh":               "Mean of the per-day minimum-hour kWh — floors near zero midday for PV premises.",
            "near_zero_midday_fraction":      "Fraction of days with midday_kwh < 0.5 kWh (deep-suppression days).",
            "summer_to_winter_ratio":         "Avg summer daily kWh / avg winter daily kWh.",
            "summer_midday_to_daily_ratio":   "Midday-to-daily ratio restricted to summer months.",
            "winter_midday_to_daily_ratio":   "Midday-to-daily ratio restricted to winter months.",
            "midday_seasonal_gap":            "winter_midday_to_daily_ratio - summer_midday_to_daily_ratio. Insolation suppresses summer midday far more than winter; nothing else produces this split.",
            "has_pv_label":                   "1 if PV is on the interconnection register. Training and validation only.",
        },
    ),
    "ml_pv_training_data": (
        "One row per customer the PV model trained on: "
        "ml_pv_detection_features at training time.",
        {},
    ),
    "ml_pv_detection_predictions": (
        "One row per customer: likelihood of rooftop solar from the "
        "champion model. pv_likely_flag with has_pv_label false marks "
        "likely unregistered PV.",
        {
            "customer_id":     "",
            "pv_probability":  "Predicted probability the customer's consumption pattern matches unregistered rooftop PV (0-1).",
            "pv_likely_flag":  "1 if pv_probability is at or above the base-rate threshold chosen at scoring time.",
            "has_pv_label":    "1 if PV is on the interconnection register; for offline evaluation, not used in scoring.",
            "scored_at":       "When the predictions were produced.",
        },
    ),
}

# COMMAND ----------

# The training snapshot copies the feature table, comments included, so it
# gets the feature columns' comments too (else it keeps old ones until the
# next training run), plus its own columns.
TABLE_COMMENTS["ml_pv_training_data"] = (TABLE_COMMENTS["ml_pv_training_data"][0], {**TABLE_COMMENTS["ml_pv_detection_features"][1], **TABLE_COMMENTS["ml_pv_training_data"][1]})

for table_name, (table_comment, column_comments) in TABLE_COMMENTS.items():
    fqn = f"`{catalog}`.`{schema}`.`{table_name}`"
    if not spark.catalog.tableExists(fqn):
        print(f"  Skip {fqn} (does not exist yet)")
        continue
    spark.sql(
        f"COMMENT ON TABLE {fqn} IS '{table_comment.replace(chr(39), chr(39) * 2)}'"
    )
    existing = {c.name for c in spark.table(fqn).schema.fields}
    for col, col_comment in column_comments.items():
        if col not in existing:
            continue
        # "" clears a comment (a column whose name says it all).
        escaped = "'" + col_comment.replace("'", "''") + "'"
        # COMMENT ON COLUMN works for both tables and (materialized) views;
        # ALTER TABLE ... ALTER COLUMN fails on views with EXPECT_TABLE_NOT_VIEW.
        spark.sql(f"COMMENT ON COLUMN {fqn}.`{col}` IS {escaped}")
    if APPLY_TAGS:
        try:
            spark.sql(
                f"ALTER TABLE {fqn} SET TAGS ('demo' = 'customer-360-for-utilities')"
            )
        except Exception as e:
            print(f"  Tag failed for {fqn}: {e}")
    print(f"  Commented {fqn}")

print("Done.")
