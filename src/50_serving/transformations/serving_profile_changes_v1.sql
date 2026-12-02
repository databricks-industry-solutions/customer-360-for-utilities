-- Contract: serving_profile_changes_v1_src
-- Key: profile_change_key (STRING, a hash of the row). Grain: one row per
-- tracked profile change — a customer's critical-care registration/removal,
-- or an account status change — derived from consecutive SCD2 versions.
-- Temporal: full history.
-- Read by: GET /api/entity/customer/:account_number/accounts → `changes`.
-- Sources: dim_customer_history, dim_account_history, dim_customer,
-- dim_account; serving_build.
-- Columns (classification): public except customer_number and
-- account_number (sensitive) — profile_change_key, effective_from, entity,
-- change_label, source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_profile_changes_v1_src
COMMENT 'One row per critical-care or account-status change in a customer profile history, synced to Lakebase.'
AS
WITH cust_versions AS (
  SELECT h.customer_id, h.effective_from, h.critical_care_flag,
         LAG(h.critical_care_flag) OVER (PARTITION BY h.customer_id ORDER BY h.effective_from) AS prev_critical_care_flag
  FROM ${source_schema}.dim_customer_history h
),
acct_versions AS (
  SELECT h.account_id, h.effective_from, h.current_status,
         LAG(h.current_status) OVER (PARTITION BY h.account_id ORDER BY h.effective_from) AS prev_current_status
  FROM ${source_schema}.dim_account_history h
),
changes AS (
  SELECT c.customer_number, v.effective_from, 'customer' AS entity, CAST(NULL AS STRING) AS account_number,
         CASE WHEN v.critical_care_flag THEN 'Critical care registered' ELSE 'Critical care removed' END AS change_label
  FROM cust_versions v
  JOIN ${source_schema}.dim_customer c ON c.customer_id = v.customer_id
  WHERE v.prev_critical_care_flag IS NOT NULL AND v.critical_care_flag != v.prev_critical_care_flag
  UNION ALL
  -- The account's current customer: account versions are scoped by
  -- dim_account.customer_id.
  SELECT c.customer_number, v.effective_from, 'account', a.account_number,
         CONCAT('Account ', v.current_status)
  FROM acct_versions v
  JOIN ${source_schema}.dim_account a  ON a.account_id = v.account_id
  JOIN ${source_schema}.dim_customer c ON c.customer_id = a.customer_id
  WHERE v.prev_current_status IS NOT NULL AND v.current_status != v.prev_current_status
)
SELECT
  md5(to_json(named_struct('c', customer_number, 'f', effective_from, 'e', entity,
                           'a', account_number, 'l', change_label))) AS profile_change_key,
  customer_number, effective_from, entity, account_number, change_label,
  b.source_version, b.built_at
FROM changes
CROSS JOIN ${source_schema}.serving_build b;
