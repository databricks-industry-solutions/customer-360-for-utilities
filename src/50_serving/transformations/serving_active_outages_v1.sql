-- Contract: serving_active_outages_v1_src
-- Key: customer_impact_key (STRING = customer_number|impact_id). Grain: one
-- row per customer × still-out impact at a premise the customer currently
-- holds (hierarchy_version.is_current), with the outage event's attributes.
-- Temporal: the active-outage snapshot as of the build.
-- Read by: GET /api/entity/customer/:account_number → `active_outage` (the
-- earliest by out_since).
-- Sources: hierarchy_version, dim_customer, fact_active_outage_customer_impact,
-- fact_active_outage_event; serving_build.
-- Columns (classification): all public except customer_number
-- (sensitive) — active_outage_id, out_since, estimated_restoration_at,
-- minutes_out_so_far, priority_restoration_flag, cause_code, weather_category,
-- crew_status, n_customers_out, source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_active_outages_v1_src
COMMENT 'One row per customer and still-out outage impact at a premise it currently holds, synced to Lakebase.'
AS
WITH cur AS (
  SELECT DISTINCT customer_id, premise_id
  FROM ${source_schema}.hierarchy_version
  WHERE is_current
)
SELECT
  CONCAT(c.customer_number, '|', i.impact_id) AS customer_impact_key,
  c.customer_number,
  i.active_outage_id,
  i.out_since,
  i.estimated_restoration_at,
  i.minutes_out_so_far,
  i.priority_restoration_flag,
  e.cause_code,
  e.weather_category,
  e.crew_status,
  e.n_customers_out,
  b.source_version,
  b.built_at
FROM cur
JOIN ${source_schema}.dim_customer c ON c.customer_id = cur.customer_id
JOIN ${source_schema}.fact_active_outage_customer_impact i
  ON i.premise_id = cur.premise_id AND i.still_out
JOIN ${source_schema}.fact_active_outage_event e ON e.active_outage_id = i.active_outage_id
CROSS JOIN ${source_schema}.serving_build b;
