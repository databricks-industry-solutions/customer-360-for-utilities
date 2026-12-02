-- Contract: serving_outage_impacts_v1_src
-- Key: impact_id (STRING). Grain: one row per outage's impact on one premise
-- (service point), with the outage's attributes.
-- Temporal: full history.
-- Read by: GET /api/entity/premise/:premise_number → `outages`;
-- the customer outage list.
-- Sources: fact_outage_customer_impact, fact_outage_events, dim_premise,
-- dim_customer; serving_build.
-- Columns (classification):
--   public: impact_id, outage_id, affected_start, affected_end, minutes_out,
--     priority_restoration_flag, cause_code, weather_category,
--     is_major_event_day, duration_bucket, circuit_affected_count,
--     source_version, built_at
--   sensitive: premise_number, customer_number

CREATE OR REFRESH MATERIALIZED VIEW serving_outage_impacts_v1_src
COMMENT 'One row per outage impact on a premise, with the outage attributes, synced to Lakebase.'
AS
SELECT
  ci.impact_id,
  p.premise_number,
  c.customer_number,
  ci.outage_id,
  ci.affected_start,
  ci.affected_end,
  ci.minutes_out,
  ci.priority_restoration_flag,
  o.cause_code,
  o.weather_category,
  o.is_major_event_day,
  o.duration_bucket,
  o.affected_customer_count                AS circuit_affected_count,
  b.source_version,
  b.built_at
FROM ${source_schema}.fact_outage_customer_impact ci
JOIN ${source_schema}.fact_outage_events o USING (outage_id)
JOIN ${source_schema}.dim_premise p        ON p.premise_id = ci.premise_id
LEFT JOIN ${source_schema}.dim_customer c  ON c.customer_id = ci.customer_id
CROSS JOIN ${source_schema}.serving_build b;
