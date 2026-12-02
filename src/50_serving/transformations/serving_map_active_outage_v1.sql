-- Contract: serving_map_active_outage_v1_src
-- Key: impact_id (STRING). Grain: one row per still-out outage impact at an
-- occupied premise (as serving_map_premise_v1_src), with its incident's attributes.
-- Temporal: the active-outage snapshot as of the build.
-- Read by: GET /api/map/territory → the browser's live-outage dots
-- and their tooltip (exec_active_outage_points.sql). The live-outage cells read
-- serving_map_premise_v1_src.is_currently_out; the incident markers stay on
-- exec_active_outage_incidents (one row per open incident, already small).
-- Sources: fact_active_outage_customer_impact, fact_active_outage_event,
-- serving_map_premise_v1_src (the territory's premises), dim_customer; serving_build.
-- Columns (classification): all public. customer_class and
-- critical_care_flag are the impacted customer's (the impact row's
-- customer_id), as exec_active_outage_points reads them.

CREATE OR REFRESH MATERIALIZED VIEW serving_map_active_outage_v1_src
COMMENT 'One row per still-out outage impact at an occupied premise, synced to Lakebase for the browser map.'
AS
SELECT
  i.impact_id,
  i.premise_id,
  c.customer_class,
  c.critical_care_flag,
  i.priority_restoration_flag,
  i.out_since,
  i.estimated_restoration_at,
  i.minutes_out_so_far,
  e.active_outage_id,
  e.cause_code,
  e.weather_category,
  e.crew_status,
  b.source_version,
  b.built_at
FROM ${source_schema}.fact_active_outage_customer_impact i
JOIN ${source_schema}.fact_active_outage_event e ON e.active_outage_id = i.active_outage_id
JOIN serving_map_premise_v1_src m                    ON m.premise_id = i.premise_id
JOIN ${source_schema}.dim_customer c             ON c.customer_id = i.customer_id
CROSS JOIN ${source_schema}.serving_build b
WHERE i.still_out;
