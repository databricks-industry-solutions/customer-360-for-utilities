-- Contract: serving_premise_profile_v1_src
-- Key: premise_number (STRING). Grain: one row per premise that has a service
-- point.
-- Temporal: current state as of the build.
-- Read by: GET /api/entity/premise/:premise_number → `header` (premise drawer
-- header, alerts, ownership line, linkage strip).
-- Sources: dim_premise, dim_service_point, bridge_account_premise,
-- bridge_premise_owner, dim_account, dim_customer, fact_der_adoption,
-- ml_pv_detection_predictions; serving_build (source_version / built_at).
-- Columns (classification):
--   public: premise_number, occupancy_class, primary_occupancy, building_subtype,
--     sqft, year_built, heating_fuel, envelope_quality, hvac_system_type, county,
--     climate_zone, current_customer_class, tenant_since, previous_customer_until,
--     previous_customer_count, pv_probability_pct, pv_likely_flag, pv_on_record,
--     pv_on_record_elsewhere, owner_basis, customer_current_premises,
--     customer_current_accounts, source_version, built_at
--   sensitive: service_address, service_city, service_state, service_zip,
--     current_account_number, current_customer_number, owner_number,
--     owner_display_name
--
-- Computed for every premise at once; a pick of one row among several uses a
-- stable tie-break.

CREATE OR REFRESH MATERIALIZED VIEW serving_premise_profile_v1_src
COMMENT 'One row per premise with a service point: the premise drawer header, synced to Lakebase.'
AS
WITH cur_link AS (
  SELECT premise_id, account_id, customer_id, link_start_date AS tenant_since
  FROM ${source_schema}.bridge_account_premise
  WHERE is_current
  QUALIFY ROW_NUMBER() OVER (PARTITION BY premise_id ORDER BY link_start_date DESC, account_id) = 1
),
prior_occ AS (
  SELECT premise_id,
         MAX(link_end_date) AS previous_customer_until,
         COUNT(*)           AS previous_customer_count
  FROM ${source_schema}.bridge_account_premise
  WHERE NOT is_current
    AND (tenancy_type IS NULL OR tenancy_type != 'vacant')
  GROUP BY premise_id
),
owner AS (
  SELECT premise_id, party_id, basis, display_name
  FROM ${source_schema}.bridge_premise_owner
  WHERE is_current
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY premise_id
    ORDER BY CASE basis WHEN 'landlord_agreement' THEN 0 WHEN 'owner_pays' THEN 1 ELSE 2 END, party_id
  ) = 1
),
cust_linkage AS (
  SELECT customer_id,
         COUNT(DISTINCT premise_id) AS customer_current_premises,
         COUNT(DISTINCT account_id) AS customer_current_accounts
  FROM ${source_schema}.bridge_account_premise
  WHERE is_current
  GROUP BY customer_id
),
pv_premise AS (
  SELECT DISTINCT premise_id FROM ${source_schema}.fact_der_adoption WHERE device_type = 'PV'
),
pv_customer AS (
  SELECT DISTINCT customer_id FROM ${source_schema}.fact_der_adoption WHERE device_type = 'PV'
)
SELECT
  p.premise_number,
  p.occupancy_class,
  p.primary_occupancy,
  p.building_subtype,
  p.sqft,
  p.year_built,
  p.heating_fuel,
  p.envelope_quality,
  p.hvac_system_type,
  p.county,
  p.climate_zone,
  REPLACE(sp.service_address, CHAR(0), '')                 AS service_address,
  sp.service_city,
  sp.service_state,
  sp.service_zip,
  a.account_number                                         AS current_account_number,
  c.customer_number                                        AS current_customer_number,
  c.customer_class                                         AS current_customer_class,
  cl.tenant_since,
  po.previous_customer_until,
  COALESCE(po.previous_customer_count, 0)                  AS previous_customer_count,
  ROUND(100 * pv.pv_probability, 1)                        AS pv_probability_pct,
  CAST(pv.pv_likely_flag AS BOOLEAN)                       AS pv_likely_flag,
  pvp.premise_id IS NOT NULL                               AS pv_on_record,
  cl.customer_id IS NOT NULL AND pvc.customer_id IS NOT NULL AS pv_on_record_elsewhere,
  oc.customer_number                                       AS owner_number,
  REPLACE(o.display_name, CHAR(0), '')                     AS owner_display_name,
  o.basis                                                  AS owner_basis,
  COALESCE(lk.customer_current_premises, 0) AS customer_current_premises,
  COALESCE(lk.customer_current_accounts, 0) AS customer_current_accounts,
  b.source_version,
  b.built_at
FROM ${source_schema}.dim_premise p
JOIN ${source_schema}.dim_service_point sp               ON sp.premise_id = p.premise_id AND sp.is_primary_service_point
LEFT JOIN cur_link cl                                    ON cl.premise_id = p.premise_id
LEFT JOIN ${source_schema}.dim_account a                 ON a.account_id = cl.account_id
LEFT JOIN ${source_schema}.dim_customer c                ON c.customer_id = cl.customer_id
LEFT JOIN prior_occ po                                   ON po.premise_id = p.premise_id
LEFT JOIN ${source_schema}.ml_pv_detection_predictions pv ON pv.customer_id = cl.customer_id
LEFT JOIN owner o                                        ON o.premise_id = p.premise_id
LEFT JOIN ${source_schema}.dim_customer oc               ON oc.customer_id = o.party_id
LEFT JOIN cust_linkage lk                                ON lk.customer_id = cl.customer_id
LEFT JOIN pv_premise pvp                                 ON pvp.premise_id = p.premise_id
LEFT JOIN pv_customer pvc                                ON pvc.customer_id = cl.customer_id
CROSS JOIN ${source_schema}.serving_build b;
