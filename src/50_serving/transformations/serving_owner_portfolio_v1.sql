-- Contract: serving_owner_portfolio_v1_src
-- Key: owner_premise_key (STRING = owner_number|premise_number).
-- Grain: one row per premise a party currently owns that has a service point
-- and a location.
-- Temporal: current ownership and current tenant as of the build; kWh over
-- the demo config's billing window.
-- Read by: GET /api/entity/owner/:owner_number → `portfolio` (the roster and
-- "Frame portfolio").
-- Sources: bridge_premise_owner, bridge_account_premise, dim_customer,
-- dim_premise, dim_service_point, dim_premise_h3, dim_account,
-- fact_customer_billing, curated_demo_config; serving_build.
-- Columns (classification):
--   public: owner_premise_key, building_subtype, sqft, tenancy_type,
--     tenant_since, avg_monthly_kwh, source_version, built_at
--   sensitive: owner_number, premise_number, service_address, service_city,
--     service_state, latitude, longitude, tenant_account_number,
--     tenant_customer_number

CREATE OR REFRESH MATERIALIZED VIEW serving_owner_portfolio_v1_src
COMMENT 'One row per premise a property owner currently holds, with its current tenant, synced to Lakebase.'
AS
WITH portfolio AS (
  SELECT party_id, premise_id
  FROM ${source_schema}.bridge_premise_owner
  WHERE is_current
),
cur_link AS (
  SELECT premise_id, account_id, customer_id, tenancy_type, link_start_date
  FROM ${source_schema}.bridge_account_premise
  WHERE is_current
),
-- Summed across the premise's service points per month first, then averaged.
kwh AS (
  SELECT premise_id, AVG(month_total_kwh) AS avg_monthly_kwh
  FROM (
    SELECT sp.premise_id, cb.bill_period_end, SUM(cb.total_kwh) AS month_total_kwh
    FROM portfolio p
    JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = p.premise_id
    JOIN ${source_schema}.fact_customer_billing cb ON cb.service_point_id = sp.service_point_id
    CROSS JOIN ${source_schema}.curated_demo_config cfg
    WHERE cb.bill_period_end BETWEEN ADD_MONTHS(cfg.as_of_date, -cfg.billing_lookback_months) AND cfg.as_of_date
    GROUP BY sp.premise_id, cb.bill_period_end
  )
  GROUP BY premise_id
)
SELECT
  CONCAT(o.customer_number, '|', dp.premise_number)  AS owner_premise_key,
  o.customer_number                                  AS owner_number,
  dp.premise_number,
  REPLACE(sp.service_address, CHAR(0), '')           AS service_address,
  sp.service_city,
  sp.service_state,
  dp.building_subtype,
  dp.sqft,
  h3.latitude,
  h3.longitude,
  a.account_number                                   AS tenant_account_number,
  c.customer_number                                  AS tenant_customer_number,
  COALESCE(cl.tenancy_type, 'vacant')                AS tenancy_type,
  cl.link_start_date                                 AS tenant_since,
  k.avg_monthly_kwh,
  b.source_version,
  b.built_at
FROM portfolio p
JOIN ${source_schema}.dim_customer o           ON o.customer_id = p.party_id
JOIN ${source_schema}.dim_premise dp           ON dp.premise_id = p.premise_id
-- One service point per premise (a sub-metered premise's share the address).
JOIN ${source_schema}.dim_service_point sp     ON sp.premise_id = p.premise_id AND sp.is_primary_service_point
JOIN ${source_schema}.dim_premise_h3 h3        ON h3.premise_id = p.premise_id
LEFT JOIN cur_link cl                          ON cl.premise_id = p.premise_id
LEFT JOIN ${source_schema}.dim_account a       ON a.account_id = cl.account_id
LEFT JOIN ${source_schema}.dim_customer c      ON c.customer_id = cl.customer_id
LEFT JOIN kwh k                                ON k.premise_id = p.premise_id
CROSS JOIN ${source_schema}.serving_build b;
