-- Contract: serving_map_premise_v1_src
-- Key: premise_id (BIGINT). Grain: one row per occupied premise (a current
-- billing link, bridge_account_premise.is_current, with a location and a
-- known customer) and its current customer: the population exec_map_cells
-- reads. The theme, program and active-outage map tables read their premises
-- from this table, so all four share this one definition. dim_account is a
-- LEFT JOIN because the cells don't need it (account_number is resolved on
-- demand).
-- Temporal: current links, 90-day windows ending at curated_demo_config.as_of_date.
-- Read by: GET /api/map/territory, which encodes it for the
-- browser's territory worker. The browser rebuilds today's /cells, /points,
-- /program-cells and /active-outage-cells answers from it, so every field
-- here mirrors one that exec_map_cells.sql, exec_map_program_cells.sql,
-- exec_map_active_outage_cells.sql or geniePlugin's POINT_COLS reads.
-- Sources: dim_premise_h3, bridge_account_premise, dim_account, dim_customer,
-- ml_complaint_risk_scores, fact_customer_complaints, fact_outage_customer_impact,
-- fact_program_enrollment, fact_active_outage_customer_impact,
-- curated_demo_config; serving_build.
-- Columns (classification):
--   public: premise_id, latitude, longitude, h3_res5..h3_res9, segments, flags,
--     counts, scores, source_version, built_at
--   sensitive: premise_number, account_number, customer_id (resolved on demand
--     by POST /api/map/rows, never in the bulk territory payload)
--
-- Two complaint counts on purpose: recent_complaint_count_90d is
-- dim_customer's (filters, attention score, dots); complaints_customer_90d is
-- counted from the fact, as the customer-grain complaint layer counts it.
-- Customer-level fields repeat on every premise of a multi-site customer; the
-- browser counts such a customer once per cell where today's SQL does.

CREATE OR REFRESH MATERIALIZED VIEW serving_map_premise_v1_src
COMMENT 'One row per occupied premise with its current customer''s map attributes, synced to Lakebase for the browser map.'
AS
WITH cfg AS (
  SELECT as_of_date, complaint_window_days FROM ${source_schema}.curated_demo_config
),
complaints_90d AS (
  SELECT fc.customer_id, fc.premise_id
  FROM ${source_schema}.fact_customer_complaints fc
  CROSS JOIN cfg
  WHERE fc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date
),
customer_complaints AS (
  SELECT customer_id,
         COUNT(*)                                     AS complaints_customer_90d,
         COUNT(CASE WHEN premise_id IS NULL THEN 1 END) AS complaints_unmapped_90d
  FROM complaints_90d
  GROUP BY customer_id
),
premise_complaints AS (
  SELECT premise_id, COUNT(*) AS complaints_premise_90d
  FROM complaints_90d
  WHERE premise_id IS NOT NULL
  GROUP BY premise_id
),
premise_outages AS (
  SELECT oi.premise_id, SUM(oi.minutes_out) AS outage_minutes_premise_90d
  FROM ${source_schema}.fact_outage_customer_impact oi
  CROSS JOIN cfg
  WHERE oi.affected_start >= DATE_SUB(cfg.as_of_date, 90)
    AND oi.affected_start <= cfg.as_of_date
  GROUP BY oi.premise_id
),
enrolled_any AS (
  SELECT DISTINCT customer_id
  FROM ${source_schema}.fact_program_enrollment
  WHERE enrollment_status IN ('active', 'completed')
),
out_now AS (
  SELECT DISTINCT premise_id
  FROM ${source_schema}.fact_active_outage_customer_impact
  WHERE still_out
)
SELECT
  h3.premise_id,
  h3.premise_number,
  a.account_number,
  CAST(c.customer_id AS STRING)                    AS customer_id,
  h3.latitude,
  h3.longitude,
  h3.h3_res5,
  h3.h3_res6,
  h3.h3_res7,
  h3.h3_res8,
  h3.h3_res9,
  c.customer_class,
  c.usage_band,
  c.engagement_tier,
  c.churn_risk_band,
  c.payment_stressed_flag,
  c.high_user_flag,
  c.critical_care_flag,
  c.liheap_eligible,
  c.recent_complaint_count_90d,
  c.recent_outage_minutes_90d,
  c.digital_adoption_score,
  COALESCE(cc.complaints_customer_90d, 0)          AS complaints_customer_90d,
  COALESCE(pc.complaints_premise_90d, 0)           AS complaints_premise_90d,
  COALESCE(cc.complaints_unmapped_90d, 0)          AS complaints_unmapped_90d,
  COALESCE(po.outage_minutes_premise_90d, 0)       AS outage_minutes_premise_90d,
  s.p_complaint_30d,
  s.risk_tier,
  s.top_category,
  (e.customer_id IS NOT NULL)                      AS enrolled_any,
  (o.premise_id IS NOT NULL)                       AS is_currently_out,
  -- The customer's premises in the territory: > 1 = counted once per cell
  -- at customer grain (the territory's shared_customer table).
  COUNT(*) OVER (PARTITION BY c.customer_id)       AS customer_premise_count,
  -- geniePlugin ATTENTION_SCORE (the dot sort and the rail's top list).
  CASE WHEN c.payment_stressed_flag THEN 4 ELSE 0 END
    + CASE WHEN c.churn_risk_band = 'high' THEN 3 ELSE 0 END
    + LEAST(c.recent_complaint_count_90d, 5)
    + CASE WHEN c.recent_outage_minutes_90d >= 180 THEN 2 ELSE 0 END
    + CASE WHEN c.critical_care_flag THEN 2 ELSE 0 END AS attention_score,
  b.source_version,
  b.built_at
FROM ${source_schema}.dim_premise_h3 h3
JOIN ${source_schema}.bridge_account_premise l ON l.premise_id = h3.premise_id AND l.is_current
LEFT JOIN ${source_schema}.dim_account a       ON a.account_id = l.account_id
JOIN ${source_schema}.dim_customer c           ON c.customer_id = l.customer_id
LEFT JOIN ${source_schema}.ml_complaint_risk_scores s ON s.customer_id = c.customer_id
LEFT JOIN customer_complaints cc ON cc.customer_id = c.customer_id
LEFT JOIN premise_complaints  pc ON pc.premise_id = h3.premise_id
LEFT JOIN premise_outages     po ON po.premise_id = h3.premise_id
LEFT JOIN enrolled_any        e  ON e.customer_id = c.customer_id
LEFT JOIN out_now             o  ON o.premise_id = h3.premise_id
CROSS JOIN ${source_schema}.serving_build b;
