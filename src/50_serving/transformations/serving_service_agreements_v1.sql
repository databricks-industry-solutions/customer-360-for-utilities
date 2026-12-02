-- Contract: serving_service_agreements_v1_src
-- Key: service_agreement_number (STRING). Grain: one row per service
-- agreement (rate history) of an account, with the account's customer.
-- Temporal: full history.
-- Read by: GET /api/entity/customer/:account_number/accounts → `rates`.
-- Sources: dim_service_agreement, dim_account, dim_customer,
-- dim_rate_schedule; serving_build.
-- Columns (classification): public except customer_number and
-- account_number (sensitive) — service_agreement_number, agreement_seq,
-- rate_display_name, rate_schedule, effective_date, termination_date,
-- is_current, termination_reason, source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_service_agreements_v1_src
COMMENT 'One row per service agreement (rate period) of an account, synced to Lakebase.'
AS
SELECT
  sa.service_agreement_number,
  c.customer_number,
  a.account_number,
  sa.agreement_seq,
  r.rate_display_name,
  sa.rate_schedule,
  sa.effective_date,
  sa.termination_date,
  sa.is_current,
  sa.termination_reason,
  b.source_version,
  b.built_at
FROM ${source_schema}.dim_service_agreement sa
JOIN ${source_schema}.dim_account a  ON a.account_id = sa.account_id
JOIN ${source_schema}.dim_customer c ON c.customer_id = a.customer_id
LEFT JOIN ${source_schema}.dim_rate_schedule r ON r.rate_schedule_id = sa.rate_schedule
CROSS JOIN ${source_schema}.serving_build b;
