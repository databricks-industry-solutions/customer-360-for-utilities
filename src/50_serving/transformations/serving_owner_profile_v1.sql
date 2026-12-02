-- Contract: serving_owner_profile_v1_src
-- Key: owner_number (STRING = dim_customer.customer_number of the owner party).
-- Grain: one row per party that currently owns at least one premise.
-- Temporal: current ownership (bridge_account_premise / bridge_premise_owner
-- is_current) as of the build; kWh over the demo config's billing window.
-- Read by: GET /api/entity/owner/:owner_number → `header` (owner drawer
-- header and alerts).
-- Sources: bridge_premise_owner, bridge_account_premise, dim_customer,
-- dim_service_point, fact_customer_billing, curated_demo_config; serving_build.
-- Columns (classification):
--   public: basis, owns_since, n_premises, n_currently_vacant,
--     n_historical_vacancies, avg_monthly_kwh_portfolio, source_version, built_at
--   sensitive: owner_number, display_name
--
-- Computed for every owner at once. basis and display_name are one value per
-- party (MIN, so the pick is deterministic).

CREATE OR REFRESH MATERIALIZED VIEW serving_owner_profile_v1_src
COMMENT 'One row per current property owner: the owner drawer header, synced to Lakebase.'
AS
WITH portfolio AS (
  SELECT party_id, premise_id, basis, display_name, owns_from
  FROM ${source_schema}.bridge_premise_owner
  WHERE is_current
),
occupied AS (
  SELECT DISTINCT premise_id
  FROM ${source_schema}.bridge_account_premise
  WHERE is_current
),
historical_vacancy AS (
  SELECT DISTINCT premise_id
  FROM ${source_schema}.bridge_account_premise
  WHERE tenancy_type = 'vacant'
),
-- Summed across a premise's service points per month first (a sub-metered
-- premise bills one row per service point), then averaged per owner.
kwh AS (
  SELECT party_id, AVG(month_total_kwh) AS avg_monthly_kwh
  FROM (
    SELECT p.party_id, sp.premise_id, cb.bill_period_end, SUM(cb.total_kwh) AS month_total_kwh
    FROM portfolio p
    JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = p.premise_id
    JOIN ${source_schema}.fact_customer_billing cb ON cb.service_point_id = sp.service_point_id
    CROSS JOIN ${source_schema}.curated_demo_config cfg
    WHERE cb.bill_period_end BETWEEN ADD_MONTHS(cfg.as_of_date, -cfg.billing_lookback_months) AND cfg.as_of_date
    GROUP BY p.party_id, sp.premise_id, cb.bill_period_end
  )
  GROUP BY party_id
),
owners AS (
  SELECT
    p.party_id,
    MIN(p.display_name)                                                  AS display_name,
    MIN(p.basis)                                                         AS basis,
    MIN(p.owns_from)                                                     AS owns_since,
    COUNT(DISTINCT p.premise_id)                                         AS n_premises,
    COUNT(DISTINCT CASE WHEN o.premise_id IS NULL THEN p.premise_id END) AS n_currently_vacant,
    COUNT(DISTINCT hv.premise_id)                                        AS n_historical_vacancies
  FROM portfolio p
  LEFT JOIN occupied o            ON o.premise_id = p.premise_id
  LEFT JOIN historical_vacancy hv ON hv.premise_id = p.premise_id
  GROUP BY p.party_id
)
SELECT
  c.customer_number   AS owner_number,
  ow.display_name,
  ow.basis,
  ow.owns_since,
  ow.n_premises,
  ow.n_currently_vacant,
  ow.n_historical_vacancies,
  k.avg_monthly_kwh   AS avg_monthly_kwh_portfolio,
  b.source_version,
  b.built_at
FROM owners ow
JOIN ${source_schema}.dim_customer c ON c.customer_id = ow.party_id
LEFT JOIN kwh k                      ON k.party_id = ow.party_id
CROSS JOIN ${source_schema}.serving_build b;
