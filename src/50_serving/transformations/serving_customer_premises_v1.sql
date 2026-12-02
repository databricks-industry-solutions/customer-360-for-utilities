-- Contract: serving_customer_premises_v1_src
-- Key: customer_premise_key (STRING = customer_number|premise_number).
-- Grain: one row per premise a customer currently holds (any of its accounts).
-- Temporal: current links (bridge_account_premise.is_current) as of the build.
-- Read by: GET /api/entity/customer/:account_number → `premises`
-- (the site switcher and multi-site rail).
-- Sources: bridge_account_premise, dim_customer, dim_premise,
-- dim_service_point, dim_premise_h3; serving_build.
-- Columns (classification):
--   public: customer_premise_key, source_version, built_at
--   sensitive: customer_number, premise_number, service_address, service_city,
--     service_state, latitude, longitude

CREATE OR REFRESH MATERIALIZED VIEW serving_customer_premises_v1_src
COMMENT 'One row per premise a customer currently holds, with its address and location, synced to Lakebase.'
AS
WITH cur AS (
  SELECT DISTINCT b.customer_id, b.premise_id
  FROM ${source_schema}.bridge_account_premise b
  WHERE b.is_current
)
SELECT
  CONCAT(c.customer_number, '|', pr.premise_number)  AS customer_premise_key,
  c.customer_number,
  pr.premise_number,
  REPLACE(sp.service_address, CHAR(0), '')           AS service_address,
  sp.service_city,
  sp.service_state,
  h3.latitude,
  h3.longitude,
  b.source_version,
  b.built_at
FROM cur
JOIN ${source_schema}.dim_customer c     ON c.customer_id = cur.customer_id
JOIN ${source_schema}.dim_premise pr     ON pr.premise_id = cur.premise_id
LEFT JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = cur.premise_id AND sp.is_primary_service_point
LEFT JOIN ${source_schema}.dim_premise_h3 h3 ON h3.premise_id = cur.premise_id
CROSS JOIN ${source_schema}.serving_build b;
