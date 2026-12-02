-- Contract: serving_recommendations_v1_src
-- Key: recommendation_key (STRING = account_number|program_id). Grain: one row
-- per account × recommended program, the top 5 by relevance (then rebate,
-- then program_id).
-- Temporal: as of the build (enrolments, detected devices, customer signals).
-- Read by: GET /api/entity/customer/:account_number → `recommendations`.
-- Sources: dim_account, account_current_premise, fact_program_enrollment,
-- fact_der_adoption, dim_customer, dim_premise, dim_program; serving_build.
-- Columns (classification): all public except account_number
-- (sensitive) — program_id, program_name, program_type, customer_segment,
-- rebate_amount_usd, avg_annual_kwh_saved, relevance_score, rank,
-- source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_recommendations_v1_src
COMMENT 'One row per account and recommended program, the top 5 by relevance, synced to Lakebase.'
AS
WITH acct AS (
  SELECT a.account_id, a.account_number, a.customer_id, acp.premise_id
  FROM ${source_schema}.dim_account a
  LEFT JOIN ${source_schema}.account_current_premise acp ON acp.account_id = a.account_id
),
enrolled AS (
  SELECT DISTINCT customer_id, program_id FROM ${source_schema}.fact_program_enrollment
),
detected AS (
  SELECT DISTINCT premise_id, device_type FROM ${source_schema}.fact_der_adoption
),
signals AS (
  SELECT acct.account_number, acct.customer_id, acct.premise_id,
         c.customer_class, c.high_user_flag, c.engagement_tier, c.liheap_eligible,
         p.heating_fuel, p.envelope_quality
  FROM acct
  JOIN ${source_schema}.dim_customer c ON c.customer_id = acct.customer_id
  JOIN ${source_schema}.dim_premise p  ON p.premise_id = acct.premise_id
),
programs AS (
  SELECT *,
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
scored AS (
  SELECT
    s.account_number,
    p.program_id, p.program_name, p.program_type, p.customer_segment,
    p.rebate_amount_usd, p.avg_annual_kwh_saved,
    (CASE WHEN d.device_type IS NOT NULL THEN 90 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-WX-LMI'       AND s.liheap_eligible              THEN 100 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-INSULATION'   AND s.high_user_flag               THEN  60 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-HP-REBATE'    AND s.heating_fuel != 'electricity' THEN 50 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-SMART-TSTAT'  AND s.engagement_tier != 'low'     THEN  40 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-LED-DISCOUNT'                                    THEN  20 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-HEA-AUDIT'    AND s.high_user_flag               THEN  70 ELSE 0 END)
    + (CASE WHEN p.program_id = 'PRG-APPL-FRIDGE'  AND s.envelope_quality = 'low'     THEN  25 ELSE 0 END)
      AS relevance_score
  FROM signals s
  JOIN programs p ON LOWER(p.customer_segment) = LOWER(s.customer_class)
  LEFT JOIN detected d ON d.premise_id = s.premise_id AND d.device_type = p.der_device_type
  LEFT ANTI JOIN enrolled e ON e.customer_id = s.customer_id AND e.program_id = p.program_id
),
ranked AS (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY account_number
    ORDER BY relevance_score DESC, rebate_amount_usd DESC, program_id
  ) AS rank
  FROM scored
)
SELECT
  CONCAT(account_number, '|', program_id) AS recommendation_key,
  account_number, program_id, program_name, program_type, customer_segment,
  rebate_amount_usd, avg_annual_kwh_saved, relevance_score, rank,
  b.source_version, b.built_at
FROM ranked
CROSS JOIN ${source_schema}.serving_build b
WHERE rank <= 5;
