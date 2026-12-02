-- FEMA/ORNL USA Structures raw landing.
-- Reads the per-state parquet files written by 01_download_state.py.
-- Schema is identical across states, so a single MV with read_files works.
--
-- Geometry is kept as the WKB binary blob produced by pyogrio. The curated
-- layer materializes it as a native GEOMETRY via ST_GEOMFROMWKB.

-- Notes:
-- County-filtered at download time to target_geoids (the default scope is the
-- Detroit tri-county area; the source covers all US footprints). One
-- parquet file per state/territory under the landing volume. Source:
-- s3://fema-femadata/Partners/ORNL/USA_Structures/ (CC BY 4.0).

CREATE OR REFRESH MATERIALIZED VIEW raw_buildings (
  CONSTRAINT non_null_uuid EXPECT (UUID IS NOT NULL),
  CONSTRAINT valid_latitude EXPECT (
    LATITUDE IS NULL OR LATITUDE BETWEEN -90 AND 90
  ),
  CONSTRAINT valid_longitude EXPECT (
    LONGITUDE IS NULL OR LONGITUDE BETWEEN -180 AND 180
  )
)
COMMENT 'One row per building footprint from FEMA/ORNL USA Structures, limited to the configured counties. Source data, as downloaded.'
AS
SELECT
  *,
  _metadata.file_path AS _source_file,
  current_timestamp() AS _ingested_at
FROM read_files(
  '${buildings_volume_path}',
  format => 'parquet'
);
