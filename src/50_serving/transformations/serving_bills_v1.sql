-- Contract: serving_bills_v1_src
-- Key: bill_id (STRING; one id per billing line — account, service point,
-- service agreement, month). Grain: one row per billing line, with its
-- payment and the peer benchmark for its month.
-- Temporal: full history.
-- Read by: GET /api/entity/premise/:premise_number → `bills`;
-- the customer drawer's bills.
-- Peer benchmark: from the bill's own premise (building type, sqft band,
-- bill month), not the account's current premise, which would give every
-- bill the same benchmark.
-- Sources: fact_customer_billing, fact_payment_history, dim_service_point,
-- dim_premise, dim_account, peer_monthly_usage_benchmark; serving_build.
-- Columns (classification):
--   public: bill_id, bill_period_start, bill_period_end, bill_date, due_date,
--     total_kwh, current_charges, previous_balance, total_amount_due,
--     payment_status, yoy_kwh_change_pct, yoy_bill_change_pct, bill_shock_pct,
--     amount_paid, days_late, payment_method, lateness_bucket, peer_avg_kwh,
--     peer_p75_kwh, source_version, built_at
--   sensitive: account_number, premise_number, service_point_number

CREATE OR REFRESH MATERIALIZED VIEW serving_bills_v1_src
COMMENT 'One row per billing line (account, service point, service agreement, month), with its payment and peer benchmark, synced to Lakebase.'
AS
SELECT
  cb.bill_id,
  a.account_number,
  dp.premise_number,
  sp.service_point_number,
  cb.bill_period_start,
  cb.bill_period_end,
  cb.bill_date,
  cb.due_date,
  cb.total_kwh,
  cb.current_charges,
  cb.previous_balance,
  cb.total_amount_due,
  cb.payment_status,
  cb.yoy_kwh_change_pct,
  cb.yoy_bill_change_pct,
  cb.bill_shock_pct,
  ph.amount_paid,
  ph.days_late,
  ph.payment_method,
  ph.lateness_bucket,
  pb.peer_avg_kwh,
  pb.peer_p75_kwh,
  b.source_version,
  b.built_at
FROM ${source_schema}.fact_customer_billing cb
JOIN ${source_schema}.dim_service_point sp ON sp.service_point_id = cb.service_point_id
LEFT JOIN ${source_schema}.dim_premise dp  ON dp.premise_id = sp.premise_id
LEFT JOIN ${source_schema}.dim_account a   ON a.account_id = cb.account_id
LEFT JOIN ${source_schema}.fact_payment_history ph ON ph.bill_id = cb.bill_id
LEFT JOIN ${source_schema}.peer_monthly_usage_benchmark pb
  ON pb.peer_building_subtype = dp.building_subtype
 AND pb.peer_sqft_band        = dp.sqft_band
 AND pb.year                  = YEAR(cb.bill_period_end)
 AND pb.month                 = MONTH(cb.bill_period_end)
CROSS JOIN ${source_schema}.serving_build b;
