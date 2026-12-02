# Databricks notebook source
# MAGIC %md
# MAGIC # Score complaint risk for every customer
# MAGIC
# MAGIC Loads `@champion` from UC, scores the **latest** billing cycle per
# MAGIC customer from `ml_complaint_risk_features`, and writes one row per
# MAGIC customer to `ml_complaint_risk_scores`: the five head probabilities,
# MAGIC top category, risk tier, top-3 reason codes, and the outreach playbook.
# MAGIC Consumed by the app's CSAT view (risk distribution, top-risk cohorts)
# MAGIC and the CSR profile (per-customer risk + drivers).
# MAGIC
# MAGIC Reason codes are a deterministic mapping from the customer's own
# MAGIC feature values crossing the generator's known thresholds — honest
# MAGIC here because the generator is threshold-based; add SHAP later only if
# MAGIC we want the generic story.

# COMMAND ----------

# MAGIC %pip install xgboost==2.1.3 mlflow==3.5.0 "scikit-learn>=1.6"
# MAGIC dbutils.library.restartPython()

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "customer_360")

import re

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def _check_id(value: str, label: str) -> str:
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check_id(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check_id(dbutils.widgets.get("schema").strip(), "schema")

spark.sql(f"USE CATALOG `{catalog}`")
spark.sql(f"USE SCHEMA `{schema}`")

print(f"Catalog: {catalog}")
print(f"Schema:  {schema}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Load model + latest cycle per customer

# COMMAND ----------

# MAGIC %run ./feature_spec

# COMMAND ----------

import mlflow
import pandas as pd

mlflow.set_registry_uri("databricks-uc")

model_name = f"{catalog}.{schema}.ml_complaint_predictor"
model_uri = f"models:/{model_name}@champion"
model = mlflow.pyfunc.load_model(model_uri)
print(f"Loaded {model_uri}")

# Latest bill_period_end per customer — one score row per customer. Spark
# keeps this view; only the model's inputs go to pandas.
spark.sql(
    f"""
    SELECT * FROM {catalog}.{schema}.ml_complaint_risk_features
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY customer_id ORDER BY bill_period_end DESC
    ) = 1
    """
).drop(*LABEL_COLUMNS).createOrReplaceTempView("latest_cycle")  # scoring never reads the labels

features_df = spark.table("latest_cycle").select(
    "customer_id", *NUMERIC_FEATURES, *CATEGORICAL_FEATURES
).toPandas()
print(f"Scoring {len(features_df)} customers (latest cycle each)")

encoded = pd.get_dummies(
    features_df[NUMERIC_FEATURES + CATEGORICAL_FEATURES],
    columns=CATEGORICAL_FEATURES,
    drop_first=False,
    dummy_na=False,
)
# Same sanitizer map as training time. Align to the model signature's
# column set and cast to float64 BEFORE predict: MLflow enforces the
# signature (all doubles, all required) ahead of the wrapper's own
# alignment, and get_dummies emits int64/bool columns it refuses to
# "unsafely" convert.
encoded.columns = [_safe_feature_name(c) for c in encoded.columns]
expected = model.metadata.get_input_schema().input_names()
encoded = encoded.reindex(columns=expected, fill_value=0.0).astype("float64")

proba = model.predict(encoded)
print(f"Predicted mean p_any: {proba['p_any'].mean():.2%}")

# Back to Spark as plain numbers (an all-numeric frame takes the Arrow path).
proba.insert(0, "customer_id", features_df["customer_id"].astype("int64").values)
spark.createDataFrame(proba).createOrReplaceTempView("proba")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Tiers, reason codes, playbooks

# COMMAND ----------

# Computed in Spark over every customer at once (a per-row pandas loop was
# most of this task's run time at full scale).
#   - top_category: the highest of the four category heads (first on a tie,
#     in HEADS order).
#   - risk_tier: percentile of p_any — the top 5% "high" (matches the
#     capture@5% lift metric the CSAT view leads with), the next 15%
#     "elevated", the rest baseline.
#   - top_drivers: up to three reason codes, those matching top_category
#     first. The thresholds are the generator's own recipe (bill_shock > 30%,
#     240 outage minutes / 3 outages per 30d, $300 arrears), which are also the
#     thresholds a real CX team would pick.
#   - recommended_action: the playbook for top_category.
scores = spark.sql("""
WITH p AS (
  SELECT f.customer_id, f.bill_period_end, f.preferred_channel,
    f.bill_shock_pct, f.max_outage_minutes_30d, f.outages_count_30d, f.previous_balance,
    f.late_payments_90d, f.prior_complaints_365d, f.latest_nps_365d, f.csr_contacts_90d,
    p.p_any, p.p_billing, p.p_outage, p.p_payment, p.p_service,
    CASE GREATEST(p.p_billing, p.p_outage, p.p_payment, p.p_service)
      WHEN p.p_billing THEN 'billing' WHEN p.p_outage THEN 'outage'
      WHEN p.p_payment THEN 'payment' ELSE 'service' END AS top_category,
    -- k/n by position (ties broken by customer_id), so the high tier is
    -- exactly the top 5% even where scores tie.
    ROW_NUMBER() OVER (ORDER BY p.p_any DESC, f.customer_id) / COUNT(*) OVER () AS rank_pct
  FROM latest_cycle f JOIN proba p USING (customer_id)
),
r AS (
  SELECT *, FILTER(ARRAY(
      IF(bill_shock_pct >= 0.15, NAMED_STRUCT('cat', 'billing', 'txt',
         CONCAT('Bill +', CAST(ROUND(bill_shock_pct * 100) AS BIGINT), '% vs trailing 12-mo avg')), NULL),
      IF(max_outage_minutes_30d > 240, NAMED_STRUCT('cat', 'outage', 'txt',
         CONCAT(CAST(ROUND(max_outage_minutes_30d) AS BIGINT), '-min outage in last 30d')), NULL),
      IF(outages_count_30d >= 3, NAMED_STRUCT('cat', 'outage', 'txt',
         CONCAT(CAST(ROUND(outages_count_30d) AS BIGINT), ' outages in last 30d')), NULL),
      IF(previous_balance > 300, NAMED_STRUCT('cat', 'payment', 'txt',
         CONCAT('$', CAST(ROUND(previous_balance) AS BIGINT), ' balance carried forward')), NULL),
      IF(late_payments_90d >= 2, NAMED_STRUCT('cat', 'payment', 'txt',
         CONCAT(CAST(ROUND(late_payments_90d) AS BIGINT), ' late payments in 90d')), NULL),
      IF(prior_complaints_365d >= 2, NAMED_STRUCT('cat', 'service', 'txt',
         CONCAT(CAST(ROUND(prior_complaints_365d) AS BIGINT), ' complaints in last 12 mo')), NULL),
      IF(latest_nps_365d BETWEEN 0 AND 6, NAMED_STRUCT('cat', 'service', 'txt',
         CONCAT('Recent NPS ', CAST(ROUND(latest_nps_365d) AS BIGINT), '/10')), NULL),
      IF(csr_contacts_90d >= 3, NAMED_STRUCT('cat', 'service', 'txt',
         CONCAT(CAST(ROUND(csr_contacts_90d) AS BIGINT), ' CSR contacts in 90d')), NULL)
    ), x -> x IS NOT NULL) AS reasons
  FROM p
)
SELECT
  customer_id,
  bill_period_end AS as_of_date,
  p_any AS p_complaint_30d, p_billing, p_outage, p_payment, p_service,
  top_category,
  CASE WHEN rank_pct <= 0.05 THEN 'high' WHEN rank_pct <= 0.20 THEN 'elevated' ELSE 'baseline' END AS risk_tier,
  SLICE(TRANSFORM(CONCAT(FILTER(reasons, x -> x.cat = top_category),
                         FILTER(reasons, x -> x.cat != top_category)), x -> x.txt), 1, 3) AS top_drivers,
  CASE top_category
    WHEN 'billing' THEN 'Proactive high-bill alert; offer rate review / EE audit'
    WHEN 'outage'  THEN 'Restoration follow-up; reliability credit; critical-care check'
    WHEN 'payment' THEN 'Offer payment plan; screen for LIHEAP / assistance enrollment'
    ELSE                'Priority CSR callback; confirm channel preference' END AS recommended_action,
  COALESCE(preferred_channel, 'phone') AS outreach_channel,
  current_timestamp() AS scored_at
FROM r
""")

(
    scores.write.mode("overwrite")
    .option("overwriteSchema", "true")
    .saveAsTable(f"{catalog}.{schema}.ml_complaint_risk_scores")
)
written = spark.table(f"{catalog}.{schema}.ml_complaint_risk_scores")
print(f"Wrote {written.count()} rows to ml_complaint_risk_scores")
written.groupBy("risk_tier").count().show()
print("Top-category mix in the high tier:")
written.where("risk_tier = 'high'").groupBy("top_category").count().show()
