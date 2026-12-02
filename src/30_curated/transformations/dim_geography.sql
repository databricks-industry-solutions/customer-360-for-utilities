-- Geography dimension. One row per (county_fips, census_tract) pair
-- in the demo population. Adds county-level attrs from TIGER + the
-- service-territory + climate-zone constants. The utility name is a
-- neutral placeholder; set your own name here.

CREATE OR REFRESH MATERIALIZED VIEW dim_geography
COMMENT 'One row per census tract, with its county.'
AS

WITH base AS (
  SELECT DISTINCT
    census_tract,
    county_fips,
    county,
    city,
    zip_code
  FROM ${customer_master_schema}.raw_premises
)

SELECT
  b.census_tract                                                     AS tract_id,
  b.county_fips,
  b.county                                                            AS county_name,
  b.city                                                              AS primary_city,
  b.zip_code                                                          AS primary_zip,
  -- TIGER metadata.
  tc.NAMELSAD                                                         AS county_name_lsad,
  tc.ALAND                                                            AS county_land_sqm,
  tc.AWATER                                                           AS county_water_sqm,
  -- Operating constants for the service territory. The utility name is a
  -- neutral placeholder; set your own name here.
  'Electric Utility'                                                  AS utility_name,
  '${target_state}'                                                   AS state_code,
  '5A'                                                                AS climate_zone,
  current_timestamp()                                                 AS _ingested_at
FROM base b
LEFT JOIN ${tiger_counties_schema}.raw_counties tc ON tc.GEOID = b.county_fips;
