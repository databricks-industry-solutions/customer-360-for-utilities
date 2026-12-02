-- Contract: serving_map_premise_theme_v1_src
-- Key: premise_theme_key (STRING = premise_id|sub_category). Grain: one row
-- per occupied premise (as serving_map_premise_v1_src) × complaint sub_category
-- with at least one in-window complaint, filed by the premise's current
-- customer or pinned to the premise.
-- Temporal: the 90-day complaint window ending at curated_demo_config.as_of_date.
-- Read by: GET /api/map/territory → the browser's complaint-theme
-- filter, theme-scoped complaint counts and the dominant theme per cell
-- (exec_map_cells.sql's complaint_theme / cell_themes / cell_*_complaints).
-- Sources: serving_map_premise_v1_src, fact_customer_complaints,
-- curated_demo_config; serving_build.
-- Columns (classification): all public.
--   complaints_customer: the current customer's complaints of this theme (a
--     customer-level count, repeated on each of their premises);
--   complaints_premise: complaints of this theme pinned to this premise, by
--     anyone (a prior occupant included);
--   complaints_unmapped: the current customer's complaints of this theme with
--     no premise.

CREATE OR REFRESH MATERIALIZED VIEW serving_map_premise_theme_v1_src
COMMENT 'One row per occupied premise and complaint theme with an in-window complaint, synced to Lakebase for the browser map.'
AS
WITH cfg AS (
  SELECT as_of_date, complaint_window_days FROM ${source_schema}.curated_demo_config
),
complaints_90d AS (
  SELECT fc.customer_id, fc.premise_id, fc.sub_category
  FROM ${source_schema}.fact_customer_complaints fc
  CROSS JOIN cfg
  WHERE fc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date
    AND fc.sub_category IS NOT NULL
),
occupied AS (
  -- The territory's premises and their current customer (one definition).
  SELECT premise_id, CAST(customer_id AS BIGINT) AS customer_id FROM serving_map_premise_v1_src
),
by_customer AS (
  SELECT customer_id, sub_category,
         COUNT(*)                                       AS complaints_customer,
         COUNT(CASE WHEN premise_id IS NULL THEN 1 END) AS complaints_unmapped
  FROM complaints_90d
  GROUP BY customer_id, sub_category
),
by_premise AS (
  SELECT premise_id, sub_category, COUNT(*) AS complaints_premise
  FROM complaints_90d
  WHERE premise_id IS NOT NULL
  GROUP BY premise_id, sub_category
),
keys AS (
  SELECT o.premise_id, o.customer_id, bc.sub_category FROM occupied o JOIN by_customer bc ON bc.customer_id = o.customer_id
  UNION
  SELECT o.premise_id, o.customer_id, bp.sub_category FROM occupied o JOIN by_premise bp ON bp.premise_id = o.premise_id
)
SELECT
  CONCAT(CAST(k.premise_id AS STRING), '|', k.sub_category) AS premise_theme_key,
  k.premise_id,
  k.sub_category,
  COALESCE(bc.complaints_customer, 0)  AS complaints_customer,
  COALESCE(bp.complaints_premise, 0)   AS complaints_premise,
  COALESCE(bc.complaints_unmapped, 0)  AS complaints_unmapped,
  b.source_version,
  b.built_at
FROM keys k
LEFT JOIN by_customer bc ON bc.customer_id = k.customer_id AND bc.sub_category = k.sub_category
LEFT JOIN by_premise  bp ON bp.premise_id = k.premise_id  AND bp.sub_category = k.sub_category
CROSS JOIN ${source_schema}.serving_build b;
