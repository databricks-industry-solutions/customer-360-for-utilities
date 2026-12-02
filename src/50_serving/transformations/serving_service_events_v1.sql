-- Contract: serving_service_events_v1_src
-- Key: service_event_key (STRING = service_event_id). Grain: one row per
-- service event (move-in, move-out, rate switch, meter swap) at a premise.
-- Temporal: full history. is_premise_current_account is as of the build: the
-- event's account is the premise's current account (the premise timeline's
-- "(previous customer)" label). Customer views compute their own flag.
-- Read by: GET /api/entity/premise/:premise_number → `timeline`;
-- the customer timeline.
-- Sources: fact_service_event, dim_premise, dim_account,
-- bridge_account_premise; serving_build.
-- Columns (classification):
--   public: service_event_key, service_event_id, event_type, event_date,
--     detail, meter_id, service_agreement_id, is_premise_current_account,
--     source_version, built_at
--   sensitive: premise_number, account_id, account_number

CREATE OR REFRESH MATERIALIZED VIEW serving_service_events_v1_src
COMMENT 'One row per service event (move-in, move-out, rate switch, meter swap) at a premise, synced to Lakebase.'
AS
WITH cur_link AS (
  -- The premise's current account; same tie-break as serving_premise_profile_v1_src.
  SELECT premise_id, account_id
  FROM ${source_schema}.bridge_account_premise
  WHERE is_current
  QUALIFY ROW_NUMBER() OVER (PARTITION BY premise_id ORDER BY link_start_date DESC, account_id) = 1
)
SELECT
  CAST(se.service_event_id AS STRING)          AS service_event_key,
  p.premise_number,
  se.service_event_id,
  se.event_type,
  se.event_date,
  REPLACE(se.detail, CHAR(0), '')              AS detail,
  se.account_id,
  a.account_number,
  se.meter_id,
  se.service_agreement_id,
  COALESCE(se.account_id = cl.account_id, false) AS is_premise_current_account,
  b.source_version,
  b.built_at
FROM ${source_schema}.fact_service_event se
JOIN ${source_schema}.dim_premise p      ON p.premise_id = se.premise_id
LEFT JOIN ${source_schema}.dim_account a ON a.account_id = se.account_id
LEFT JOIN cur_link cl                    ON cl.premise_id = se.premise_id
CROSS JOIN ${source_schema}.serving_build b;
