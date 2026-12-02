-- Contract: serving_customer_locations_v1_src
-- Key: customer_location_key (STRING = customer_number|premise_id|address
-- hash). Grain: one row per distinct (premise, address, location) a customer's
-- accounts have ever been linked to.
-- Temporal: full history (current and closed links).
-- Read by: GET /api/entity/customer/:account_number/accounts → `locations`
-- ("Show all premises" on the map).
-- Sources: bridge_account_premise, dim_account, dim_customer, dim_premise_h3,
-- dim_service_point; serving_build.
-- Columns (classification):
--   public: customer_location_key, premise_id, source_version, built_at
--   sensitive: customer_number, service_address, latitude, longitude

CREATE OR REFRESH MATERIALIZED VIEW serving_customer_locations_v1_src
COMMENT 'One row per distinct premise location a customer has ever been linked to, synced to Lakebase.'
AS
WITH locs AS (
  SELECT DISTINCT
    c.customer_number,
    h.premise_id,
    REPLACE(sp.service_address, CHAR(0), '') AS service_address,
    h.latitude,
    h.longitude
  FROM ${source_schema}.bridge_account_premise l
  JOIN ${source_schema}.dim_account a        ON a.account_id = l.account_id
  JOIN ${source_schema}.dim_customer c       ON c.customer_id = a.customer_id
  JOIN ${source_schema}.dim_premise_h3 h     ON h.premise_id = l.premise_id
  LEFT JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = l.premise_id
)
SELECT
  md5(to_json(named_struct('c', customer_number, 'p', premise_id, 'a', service_address,
                           'y', latitude, 'x', longitude))) AS customer_location_key,
  customer_number, premise_id, service_address, latitude, longitude,
  b.source_version, b.built_at
FROM locs
CROSS JOIN ${source_schema}.serving_build b;
