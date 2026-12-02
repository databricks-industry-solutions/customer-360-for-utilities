-- Contract: serving_meter_installations_v1_src
-- Key: meter_installation_number (STRING). Grain: one row per meter placement
-- window on a service point (a swap closes one row and opens the next).
-- Temporal: full history; is_current marks the installed meter.
-- Read by: GET /api/entity/service-point/:service_point_number/meters
-- and the customer Accounts tab's meter history (by premise, with the
-- meter's own address).
-- Sources: meter_installation, dim_service_point, dim_premise, dim_meter;
-- serving_build.
-- Columns (classification): service_address is sensitive; the rest
-- public — meter_installation_number, service_point_number, premise_number,
-- premise_id, service_address, meter_number, installation_date,
-- removal_date, is_current, installation_status, removal_reason_code,
-- manufacturer, model_number, communication_protocol, meter_status,
-- source_version, built_at.

CREATE OR REFRESH MATERIALIZED VIEW serving_meter_installations_v1_src
COMMENT 'One row per meter placement window on a service point: meter history, synced to Lakebase.'
AS
SELECT
  mi.meter_installation_number,
  sp.service_point_number,
  p.premise_number,
  mi.premise_id,
  REPLACE(sp.service_address, CHAR(0), '') AS service_address,
  mi.meter_number,
  mi.installation_date,
  mi.removal_date,
  mi.is_current,
  mi.installation_status,
  mi.removal_reason_code,
  dm.manufacturer,
  dm.model_number,
  dm.communication_protocol,
  dm.status                AS meter_status,
  b.source_version,
  b.built_at
FROM ${source_schema}.meter_installation mi
JOIN ${source_schema}.dim_service_point sp ON sp.service_point_id = mi.service_point_id
LEFT JOIN ${source_schema}.dim_premise p   ON p.premise_id = sp.premise_id
LEFT JOIN ${source_schema}.dim_meter dm    ON dm.meter_number = mi.meter_number
CROSS JOIN ${source_schema}.serving_build b;
