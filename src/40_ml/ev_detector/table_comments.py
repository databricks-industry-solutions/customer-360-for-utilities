# Databricks notebook source
# MAGIC %md
# MAGIC # Table & column comments + UC tags — ml_ev_* tables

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

# The label comes from raw_der_customer.has_ev and scoring never reads it.
# The training snapshot lets SQL and Genie query the exact rows the model saw;
# the app's customer drawer reads the predictions.
TABLE_COMMENTS = {
    "ml_ev_detection_features": (
        "One row per customer: a year of daily-meter features for "
        "detecting an EV. has_ev_label is for training only.",
        {
            "customer_id":             "",
            "customer_class":          "Residential | Commercial.",
            "income_band":             "Household income band (ACS-based), under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k.",
            "household_size":          "Household size (ACS-based).",
            "peer_building_subtype":   "Building type of the premise, for peer comparison.",
            "peer_sqft_band":          "Floor-area band of the premise, for peer comparison.",
            "avg_daily_kwh":           "Mean daily kWh delivered over 2018.",
            "std_daily_kwh":           "Day-to-day standard deviation of total kWh.",
            "median_daily_kwh":        "Median daily total kWh.",
            "max_daily_kwh":           "Max daily total kWh observed.",
            "avg_peak_hour_kwh":       "Mean of the per-day peak-hour kWh.",
            "max_peak_hour_kwh":       "Max single-hour kWh across the year (sharp spikes signal Level-2 EV charging).",
            "peak_to_mean_ratio":      "avg_peak_hour_kwh / hourly mean. >2 suggests sharp loading.",
            "coef_of_variation":       "std_daily_kwh / avg_daily_kwh. Higher = more irregular consumption.",
            "avg_summer_kwh":          "Avg daily kWh Jun–Sep.",
            "avg_winter_kwh":          "Avg daily kWh Dec–Feb.",
            "avg_shoulder_kwh":        "Avg daily kWh shoulder months.",
            "summer_to_winter_ratio":  "Avg summer / avg winter daily kWh; drops when an EV adds flat year-round load.",
            "avg_weekend_kwh":         "Mean daily kWh on Sat/Sun.",
            "avg_weekday_kwh":         "Mean daily kWh on Mon–Fri.",
            "weekday_to_weekend_ratio":"Weekday / weekend daily kWh; above 1 suggests weekday commuter charging.",
            "overnight_peak_fraction": "Fraction of days where peak hour falls 22:00-06:00.",
            "evening_peak_fraction":   "Fraction of days where peak hour falls 17:00-21:00.",
            "mode_peak_hour":          "Most-frequent peak hour of day, 0-23.",
            "has_ev_label":            "1 if the customer has an EV on record. Training and validation only.",
        },
    ),
    "ml_ev_training_data": (
        "One row per customer the EV model trained on: "
        "ml_ev_detection_features at training time.",
        {},
    ),
    "ml_ev_detection_predictions": (
        "One row per customer: EV likelihood from the champion model. "
        "ev_likely_flag with has_ev_label false marks a likely "
        "unregistered EV.",
        {
            "customer_id":     "",
            "ev_probability":  "Predicted probability the customer owns an EV (0-1).",
            "ev_likely_flag":  "1 if ev_probability is 0.5 or more.",
            "has_ev_label":    "1 if an EV is on record; for offline evaluation, not used in scoring.",
            "scored_at":       "When the predictions were produced.",
        },
    ),
}

# COMMAND ----------

# The training snapshot copies the feature table, comments included, so it
# gets the feature columns' comments too (else it keeps old ones until the
# next training run), plus its own columns.
TABLE_COMMENTS["ml_ev_training_data"] = (TABLE_COMMENTS["ml_ev_training_data"][0], {**TABLE_COMMENTS["ml_ev_detection_features"][1], **TABLE_COMMENTS["ml_ev_training_data"][1]})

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
