# Databricks notebook source
# MAGIC %md
# MAGIC # Table & column comments + UC tags — ml_complaint_* tables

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

# Features are recomputed from the curated billing, outage, payment and
# contact facts as of each bill_period_end; the label_* columns come from
# complaints filed in the following 30 days and scoring never reads them.
# ml_complaint_training_data lets SQL and Genie query the exact rows the
# model saw. The scores feed the app's CSAT view (risk distribution, top-risk
# cohorts) and the CSR profile (risk badge and drivers); the payment slice
# doubles as a payment-plan / LIHEAP outreach list.
TABLE_COMMENTS = {
    "ml_complaint_risk_features": (
        "One row per customer and billing cycle: features as of the cycle "
        "end for predicting a complaint in the next 30 days. The label_* "
        "columns are for training only.",
        {
            "customer_id":              "",
            "bill_period_end":          "The cycle end every feature is computed as of.",
            "n_accounts_billed":        "Accounts billed this cycle; more than 1 marks a multi-site customer.",
            "current_charges":          "Total current charges across the customer's accounts this cycle.",
            "total_kwh":                "Total kWh billed this cycle.",
            "bill_shock_pct":           "Worst account's bill vs its trailing 12-month average, as a fraction (0.30 = +30%). The strongest billing-complaint driver.",
            "yoy_bill_change_pct":      "Worst account's bill change vs the same month last year, as a fraction.",
            "yoy_kwh_change_pct":       "Worst account's kWh change vs the same month last year, as a fraction.",
            "previous_balance":         "Balance carried into this cycle, summed across accounts. Above $300 raises billing_process complaint risk.",
            "unpaid_carry":             "Unpaid amount carried out of this cycle.",
            "on_tou_rate_flag":         "1 if any account is on a time-of-use rate.",
            "medical_baseline_flag":    "1 if any account is on a medical-baseline rate.",
            "outages_count_30d":        "Outage events in the 30 days to bill_period_end; 3 or more raises outage-complaint risk.",
            "outage_minutes_30d":       "Total minutes out in the trailing 30 days.",
            "max_outage_minutes_30d":   "Longest single outage in the trailing 30 days, minutes; over 240 raises outage-complaint risk.",
            "outages_count_90d":        "Outage events in the trailing 90 days.",
            "outage_minutes_90d":       "Total minutes out in the trailing 90 days.",
            "days_since_last_outage":   "Days since the last outage within 90 days; 999 = none.",
            "late_payments_90d":        "Payments with days_late > 0 in the trailing 90 days.",
            "avg_days_late_90d":        "Mean days late across payments in the trailing 90 days.",
            "assistance_enrolled_flag": "1 if enrolled in any assistance program as of the cycle end.",
            "prior_complaints_90d":     "Complaints filed in the trailing 90 days (any category).",
            "prior_complaints_365d":    "Complaints filed in the trailing 365 days (any category).",
            "days_since_last_complaint":"Days since the last complaint within 365 days; 999 = none.",
            "prior_billing_complaints_365d": "Billing complaints in the trailing 365 days.",
            "prior_outage_complaints_365d":  "Outage complaints in the trailing 365 days.",
            "prior_payment_complaints_365d": "billing_process complaints in the trailing 365 days.",
            "prior_service_complaints_365d": "customer_service, service_quality and program complaints in the trailing 365 days.",
            "csr_contacts_90d":         "CSR interactions in the trailing 90 days.",
            "avg_csat_90d":             "Mean post-interaction CSAT (1-5) in the trailing 90 days; -1 = no surveyed contact.",
            "latest_nps_365d":          "Latest NPS or CSAT survey score (0-10) within 365 days; -1 = none.",
            "digital_events_90d":       "Portal and app events in the trailing 90 days; low engagement with a mail preference goes with phone complaints.",
            "customer_class":           "Residential | Commercial.",
            "income_band":              "Household income band (ACS-based), under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k.",
            "household_size":           "Household size (ACS-based).",
            "tenure":                   "own | rent.",
            "language_preference":      "Preferred language; sets the language of outreach.",
            "critical_care_flag":       "1 for a critical-care customer: prioritize outage follow-up.",
            "preferred_channel":        "email | mail | sms; also the scores' outreach_channel.",
            "autopay_enrolled_flag":    "1 if on autopay.",
            "paperless_enrolled_flag":  "1 if enrolled in paperless billing.",
            "account_tenure_years":     "Years since the primary account opened.",
            "label_any":                "1 if any complaint was filed in the 30 days after bill_period_end. Training and validation only.",
            "label_billing":            "1 if a billing-category complaint followed within 30 days. Training and validation only.",
            "label_outage":             "1 if an outage-category complaint followed within 30 days. Training and validation only.",
            "label_payment":            "1 if a billing_process complaint followed within 30 days. Training and validation only.",
            "label_service":            "1 if a customer_service / service_quality / program complaint followed within 30 days. Training and validation only.",
        },
    ),
    "ml_complaint_training_data": (
        "One row per customer and billing cycle the model trained or was "
        "tested on: ml_complaint_risk_features at training time for a sample "
        "of about 60,000 customers, plus the split. Scores cover every "
        "customer.",
        {
            "split": "train (cycles ending on or before the split date) | test (after). Split by time, as billing and outage conditions carry over within a customer.",
        },
    ),
    "ml_complaint_risk_scores": (
        "One row per customer: 30-day complaint risk from the champion "
        "model on the customer's latest billing cycle, with its drivers "
        "and a recommended action.",
        {
            "customer_id":        "",
            "as_of_date":         "The bill_period_end of the customer's latest cycle, which was scored.",
            "p_complaint_30d":    "Probability of any complaint in the next 30 days.",
            "p_billing":          "Probability of a billing complaint (driven by bill shock).",
            "p_outage":           "Probability of an outage complaint.",
            "p_payment":          "Probability of a billing_process complaint (driven by arrears).",
            "p_service":          "Probability of a customer_service, service_quality or program complaint.",
            "top_category":       "Most likely complaint category: billing | outage | payment | service.",
            "risk_tier":          "high (top 5% by p_complaint_30d) | elevated (next 15%) | baseline.",
            "top_drivers":        "Top 3 reasons, from the customer's own feature values past known thresholds, e.g. 'Bill +62% vs trailing 12-mo avg'.",
            "recommended_action": "Outreach for top_category, e.g. a high-bill alert, a payment plan and LIHEAP screening, or a restoration follow-up.",
            "outreach_channel":   "Channel for the outreach, the customer's preference: email | mail | sms.",
            "scored_at":          "When the scores were produced.",
        },
    ),
}

# COMMAND ----------

# The training snapshot copies the feature table, comments included, so it
# gets the feature columns' comments too (else it keeps old ones until the
# next training run), plus its own columns.
TABLE_COMMENTS["ml_complaint_training_data"] = (TABLE_COMMENTS["ml_complaint_training_data"][0], {**TABLE_COMMENTS["ml_complaint_risk_features"][1], **TABLE_COMMENTS["ml_complaint_training_data"][1]})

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
