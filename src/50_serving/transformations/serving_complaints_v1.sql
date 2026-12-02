-- Contract: serving_complaints_v1_src
-- Key: complaint_id (STRING). Grain: one row per complaint. premise_number is
-- null when the complaint couldn't be attributed to a premise (premise views
-- exclude those; customer views include them).
-- Temporal: full history. in_window is as of the build: inside the demo
-- config's complaint window (what the map's complaint layer counts).
-- Read by: GET /api/entity/premise/:premise_number → `complaints`;
-- the customer complaint list.
-- Sources: fact_customer_complaints, dim_premise, dim_account, dim_customer,
-- curated_demo_config; serving_build.
-- Columns (classification):
--   public: complaint_id, complaint_date, channel, category, sub_category,
--     severity, sentiment_label, resolution_status, resolution_minutes,
--     triggering_bill_amount, trailing_12_avg_bill, bill_shock_pct,
--     outage_minutes_30d, verbatim_language, driver_bill_id, driver_outage_id,
--     premise_attribution_method, in_window, source_version, built_at
--   sensitive: premise_number, filer_account_number, filer_customer_number,
--     verbatim_text

CREATE OR REFRESH MATERIALIZED VIEW serving_complaints_v1_src
COMMENT 'One row per customer complaint, with the filer and its premise when attributed, synced to Lakebase.'
AS
SELECT
  fc.complaint_id,
  p.premise_number,
  a.account_number                         AS filer_account_number,
  c.customer_number                        AS filer_customer_number,
  fc.complaint_date,
  fc.channel,
  fc.category,
  fc.sub_category,
  fc.severity,
  fc.sentiment_label,
  fc.resolution_status,
  fc.resolution_minutes,
  fc.triggering_bill_amount,
  fc.trailing_12_avg_bill,
  fc.bill_shock_pct,
  fc.outage_minutes_30d,
  fc.verbatim_language,
  REPLACE(fc.verbatim_text, CHAR(0), '')   AS verbatim_text,
  fc.driver_bill_id,
  fc.driver_outage_id,
  fc.premise_attribution_method,
  fc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date AS in_window,
  b.source_version,
  b.built_at
FROM ${source_schema}.fact_customer_complaints fc
LEFT JOIN ${source_schema}.dim_premise p   ON p.premise_id = fc.premise_id
LEFT JOIN ${source_schema}.dim_account a   ON a.account_id = fc.account_id
LEFT JOIN ${source_schema}.dim_customer c  ON c.customer_id = fc.customer_id
CROSS JOIN ${source_schema}.curated_demo_config cfg
CROSS JOIN ${source_schema}.serving_build b;
