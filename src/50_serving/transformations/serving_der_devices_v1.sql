-- Contract: serving_der_devices_v1_src
-- Key: der_device_key (STRING, a hash of the premise and the device's
-- attributes). Grain: one row per distinct DER device installed at a premise
-- (solar stays with the house; fact_der_adoption can list a device once per
-- customer, which this collapses).
-- Temporal: current installs as of the build.
-- Read by: GET /api/entity/premise/:premise_number → `der`.
-- Sources: fact_der_adoption, dim_premise; serving_build.
-- Columns (classification):
--   public: der_device_key, device_type, device_subtype,
--     system_size_kwh_or_dc, install_date, source_version, built_at
--   sensitive: premise_number

CREATE OR REFRESH MATERIALIZED VIEW serving_der_devices_v1_src
COMMENT 'One row per distinct DER device installed at a premise, synced to Lakebase.'
AS
WITH devices AS (
  SELECT DISTINCT
    p.premise_number,
    d.device_type,
    d.device_subtype,
    d.system_size_kwh_or_dc,
    d.install_date
  FROM ${source_schema}.fact_der_adoption d
  JOIN ${source_schema}.dim_premise p ON p.premise_id = d.premise_id
)
SELECT
  md5(to_json(named_struct(
    'p', premise_number, 't', device_type, 's', device_subtype,
    'k', system_size_kwh_or_dc, 'd', install_date
  )))                                      AS der_device_key,
  premise_number,
  device_type,
  device_subtype,
  system_size_kwh_or_dc,
  install_date,
  b.source_version,
  b.built_at
FROM devices
CROSS JOIN ${source_schema}.serving_build b;
