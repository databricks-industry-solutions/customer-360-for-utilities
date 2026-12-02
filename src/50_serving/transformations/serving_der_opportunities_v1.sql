-- Contract: serving_der_opportunities_v1_src
-- Key: der_opportunity_key (STRING, a hash of account and device). Grain: one
-- row per account × distinct device detected at its current premise, with the
-- best (highest-rebate) active program for that device type the customer
-- isn't enrolled in, for every account.
-- Temporal: as of the build.
-- Read by: GET /api/entity/customer/:account_number → `der_opportunities`.
-- Sources: dim_account, account_current_premise, fact_der_adoption,
-- fact_program_enrollment, dim_program; serving_build.
-- Columns (classification): all public except account_number
-- (sensitive) — device_type, device_subtype, system_size_kwh_or_dc,
-- program_id, program_name, program_type, rebate_amount_usd,
-- avg_annual_kwh_saved, source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_der_opportunities_v1_src
COMMENT 'One row per account and detected DER device, with the best program it is not enrolled in, synced to Lakebase.'
AS
WITH acct AS (
  SELECT a.account_number, a.customer_id, acp.premise_id
  FROM ${source_schema}.dim_account a
  LEFT JOIN ${source_schema}.account_current_premise acp ON acp.account_id = a.account_id
),
detected AS (
  SELECT DISTINCT acct.account_number, acct.customer_id,
         d.device_type, d.device_subtype, d.system_size_kwh_or_dc
  FROM acct
  JOIN ${source_schema}.fact_der_adoption d ON d.premise_id = acct.premise_id
),
enrolled AS (
  SELECT DISTINCT customer_id, program_id
  FROM ${source_schema}.fact_program_enrollment
  WHERE enrollment_status IN ('active', 'completed')
),
program_device AS (
  SELECT program_id, program_name, program_type, rebate_amount_usd, avg_annual_kwh_saved,
    CASE
      WHEN program_id IN ('PRG-EV-CHARGER','PRG-TOU-EV') OR program_name ILIKE '%EV%'         THEN 'EV'
      WHEN program_id IN ('PRG-HP-REBATE','PRG-HPWH')    OR program_name ILIKE '%heat pump%'  THEN 'HEAT_PUMP'
      WHEN program_id IN ('PRG-SMART-TSTAT','PRG-BYOT')  OR program_name ILIKE '%thermostat%' THEN 'SMART_TSTAT'
      WHEN program_name ILIKE '%solar%' OR program_name ILIKE '%PV%'                          THEN 'PV'
      ELSE NULL
    END AS der_device_type
  FROM ${source_schema}.dim_program
  WHERE program_status = 'Active'
),
best AS (
  SELECT d.*, pd.program_id, pd.program_name, pd.program_type, pd.rebate_amount_usd, pd.avg_annual_kwh_saved
  FROM detected d
  JOIN program_device pd ON pd.der_device_type = d.device_type
  LEFT ANTI JOIN enrolled e ON e.customer_id = d.customer_id AND e.program_id = pd.program_id
  -- Per account and device type, as the per-key query's QUALIFY does.
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY d.account_number, d.device_type
    ORDER BY pd.rebate_amount_usd DESC NULLS LAST, pd.program_id, d.device_subtype, d.system_size_kwh_or_dc
  ) = 1
)
SELECT
  md5(to_json(named_struct('a', account_number, 't', device_type, 's', device_subtype,
                           'k', system_size_kwh_or_dc))) AS der_opportunity_key,
  account_number, device_type, device_subtype, system_size_kwh_or_dc,
  program_id, program_name, program_type, rebate_amount_usd, avg_annual_kwh_saved,
  b.source_version, b.built_at
FROM best
CROSS JOIN ${source_schema}.serving_build b;
