-- Contract: serving_program_reference_v1_src
-- Key: program_id (STRING, dim_program.program_id).
-- Grain: one row per DSM program, active or closed (the route filters on
-- program_status).
-- Temporal: enrollment counts as of the build.
-- Read by: GET /api/reference → `programs` (the Explorer's program-layer
-- picker).
-- Sources: dim_program, fact_program_enrollment; serving_build.
-- Columns (classification):
--   public: all
--
-- Every program, active or not (the route keeps Active ones): n_enrolled is the customers
-- with an active or completed enrollment.

CREATE OR REFRESH MATERIALIZED VIEW serving_program_reference_v1_src
COMMENT 'One row per DSM program with its enrollment count, synced to Lakebase.'
AS
WITH enrolled AS (
  SELECT program_id,
         COUNT(DISTINCT CASE WHEN enrollment_status IN ('active', 'completed') THEN customer_id END) AS n_enrolled
  FROM ${source_schema}.fact_program_enrollment
  GROUP BY program_id
)
SELECT
  p.program_id,
  p.program_name,
  p.program_type,
  p.customer_segment,
  p.rebate_amount_usd,
  p.avg_annual_kwh_saved,
  p.program_status,
  COALESCE(e.n_enrolled, 0) AS n_enrolled,
  b.source_version,
  b.built_at
FROM ${source_schema}.dim_program p
LEFT JOIN enrolled e ON e.program_id = p.program_id
CROSS JOIN ${source_schema}.serving_build b;
