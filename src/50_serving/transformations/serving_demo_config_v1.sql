-- Contract: serving_demo_config_v1_src
-- Key: config_key (STRING, always 'current').
-- Grain: one row — curated_demo_config's single row (the dataset's "now" and
-- its display windows).
-- Temporal: as of the build.
-- Read by: GET /api/reference → `demo_config` (CsatView's period picker).
-- Sources: curated_demo_config; serving_build.
-- Columns (classification):
--   public: all
--
-- Carries all three display windows, so a later reader doesn't need a v2.

CREATE OR REFRESH MATERIALIZED VIEW serving_demo_config_v1_src
COMMENT 'One row: the dataset''s as-of date and display windows, synced to Lakebase.'
AS
SELECT
  'current'                   AS config_key,
  cfg.as_of_date,
  cfg.history_months,
  cfg.complaint_window_days,
  cfg.billing_lookback_months,
  b.source_version,
  b.built_at
FROM ${source_schema}.curated_demo_config cfg
CROSS JOIN ${source_schema}.serving_build b;
