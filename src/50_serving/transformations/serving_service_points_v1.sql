-- Contract: serving_service_points_v1_src
-- Key: service_point_number (STRING). Grain: one row per service point.
-- Temporal: current state; the current meter is meter_installation.is_current.
-- Read by: GET /api/entity/premise/:premise_number → `service_points`.
-- Sources: dim_service_point, dim_premise, meter_installation; serving_build.
-- Columns (classification): all public — service_point_number,
-- premise_number, commodity, phase_code, nominal_service_voltage,
-- current_meter_number, meter_installed_date, installation_status,
-- source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_service_points_v1_src
COMMENT 'One row per service point, with its current meter: the premise drawer service-point list, synced to Lakebase.'
AS
SELECT
  sp.service_point_number,
  p.premise_number,
  sp.commodity,
  sp.phase_code,
  sp.nominal_service_voltage,
  mi.meter_number          AS current_meter_number,
  mi.installation_date     AS meter_installed_date,
  mi.installation_status,
  b.source_version,
  b.built_at
FROM ${source_schema}.dim_service_point sp
JOIN ${source_schema}.dim_premise p ON p.premise_id = sp.premise_id
LEFT JOIN ${source_schema}.meter_installation mi
  ON mi.service_point_id = sp.service_point_id
 AND mi.is_current
CROSS JOIN ${source_schema}.serving_build b;
