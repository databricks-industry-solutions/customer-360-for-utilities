-- Contract: serving_account_profile_v1_src
-- Key: account_number (STRING). Grain: one row per account, with its
-- customer_number (how the customer drawer resolves an account to the
-- customer-scoped panels). has_header marks the accounts
-- with a drawer header (a current premise with a service point and a customer
-- on file).
-- Temporal: current state as of the build; usage is the demo config's
-- billing lookback window.
-- Read by: GET /api/entity/customer/:account_number → `header`, and as the
-- account → customer resolver for every customer panel.
-- Sources: dim_account, account_current_premise, dim_customer, dim_premise,
-- dim_service_point, bridge_account_premise, bridge_customer_hierarchy,
-- fact_customer_billing, peer_monthly_usage_benchmark, curated_demo_config,
-- ml_complaint_risk_scores, ml_ev_detection_predictions; serving_build.
-- Columns (classification):
--   public: has_header, customer_class, customer_type, language_preference,
--     high_user_flag, engagement_tier, digital_adoption_score, churn_risk_band,
--     recent_outage_minutes_90d, recent_outage_events_90d,
--     recent_complaint_count_90d, avg_monthly_kwh_12mo,
--     peer_p75_avg_monthly_kwh, peer_building_subtype, peer_sqft_band,
--     customer_since_date, tenant_since, previous_customer_until,
--     previous_customer_count, rate_display_name, autopay_enrolled,
--     paperless_enrolled, preferred_channel, account_tenure_band,
--     account_status, complaint_risk_pct, complaint_risk_tier,
--     complaint_risk_category, complaint_risk_drivers, complaint_risk_action,
--     ev_probability_pct, ev_likely_flag, ev_on_record, county,
--     building_subtype, sqft, year_built, heating_fuel, envelope_quality,
--     current_premises, current_accounts, source_version, built_at
--   sensitive: account_number, premise_number, customer_number, customer_name,
--     service_address, service_city, service_state, service_zip,
--     parent_org_name, critical_care_flag, liheap_eligible,
--     payment_stressed_flag, payment_late_flag
--
-- Computed for every account at once; a pick of one row among several uses a
-- stable tie-break.

CREATE OR REFRESH MATERIALIZED VIEW serving_account_profile_v1_src
COMMENT 'One row per account, with its customer and the customer drawer header, synced to Lakebase.'
AS
WITH acct AS (
  SELECT a.account_id, a.customer_id, acp.premise_id
  FROM ${source_schema}.dim_account a
  LEFT JOIN ${source_schema}.account_current_premise acp ON acp.account_id = a.account_id
),
linkage AS (
  SELECT customer_id,
         COUNT(DISTINCT premise_id) AS current_premises,
         COUNT(DISTINCT account_id) AS current_accounts
  FROM ${source_schema}.bridge_account_premise
  WHERE is_current
  GROUP BY customer_id
),
hierarchy AS (
  SELECT h.child_customer_id AS customer_id, p.customer_name AS parent_org_name
  FROM ${source_schema}.bridge_customer_hierarchy h
  JOIN ${source_schema}.dim_customer p ON p.customer_id = h.parent_customer_id
  WHERE h.is_current
  QUALIFY ROW_NUMBER() OVER (PARTITION BY h.child_customer_id ORDER BY h.parent_customer_id) = 1
),
cur_link AS (
  SELECT b.account_id, b.link_start_date AS tenant_since
  FROM ${source_schema}.bridge_account_premise b
  JOIN acct ON acct.account_id = b.account_id AND acct.premise_id = b.premise_id
  WHERE b.is_current
  QUALIFY ROW_NUMBER() OVER (PARTITION BY b.account_id ORDER BY b.link_start_date DESC, b.account_premise_link_id) = 1
),
prior_occ AS (
  SELECT premise_id,
         MAX(link_end_date) AS previous_customer_until,
         COUNT(*)           AS previous_customer_count
  FROM ${source_schema}.bridge_account_premise
  WHERE NOT is_current
  GROUP BY premise_id
),
site_usage AS (
  SELECT account_id, AVG(total_kwh) AS avg_monthly_kwh_12mo
  FROM (
    SELECT cb.account_id, cb.bill_period_end, SUM(cb.total_kwh) AS total_kwh
    FROM ${source_schema}.fact_customer_billing cb
    CROSS JOIN ${source_schema}.curated_demo_config cfg
    WHERE cb.bill_period_end BETWEEN ADD_MONTHS(cfg.as_of_date, -cfg.billing_lookback_months) AND cfg.as_of_date
    GROUP BY cb.account_id, cb.bill_period_end
  )
  GROUP BY account_id
),
peer AS (
  SELECT peer_building_subtype, peer_sqft_band, AVG(peer_p75_kwh) AS peer_p75_avg_monthly_kwh
  FROM ${source_schema}.peer_monthly_usage_benchmark
  GROUP BY peer_building_subtype, peer_sqft_band
)
SELECT
  a.account_number,
  c.customer_number,
  (p.premise_id IS NOT NULL AND sp.premise_id IS NOT NULL AND c.customer_id IS NOT NULL) AS has_header,
  p.premise_number,
  c.customer_class,
  REPLACE(c.customer_name, CHAR(0), '')                              AS customer_name,
  c.customer_type,
  c.language_preference,
  c.critical_care_flag,
  c.liheap_eligible,
  c.payment_stressed_flag,
  c.payment_late_flag,
  (su.avg_monthly_kwh_12mo > pr.peer_p75_avg_monthly_kwh)            AS high_user_flag,
  c.engagement_tier,
  c.digital_adoption_score,
  c.churn_risk_band,
  c.recent_outage_minutes_90d,
  c.recent_outage_events_90d,
  c.recent_complaint_count_90d,
  ROUND(su.avg_monthly_kwh_12mo, 0)                                  AS avg_monthly_kwh_12mo,
  ROUND(pr.peer_p75_avg_monthly_kwh, 0)                              AS peer_p75_avg_monthly_kwh,
  p.building_subtype                                                 AS peer_building_subtype,
  p.sqft_band                                                        AS peer_sqft_band,
  c.customer_since_date,
  cl.tenant_since,
  po.previous_customer_until,
  COALESCE(po.previous_customer_count, 0)                            AS previous_customer_count,
  a.rate_display_name,
  a.autopay_enrolled,
  a.paperless_enrolled,
  a.preferred_channel,
  a.account_tenure_band,
  a.current_status                                                   AS account_status,
  ROUND(100 * s.p_complaint_30d, 1)                                  AS complaint_risk_pct,
  s.risk_tier                                                        AS complaint_risk_tier,
  s.top_category                                                     AS complaint_risk_category,
  array_join(s.top_drivers, ' · ')                                   AS complaint_risk_drivers,
  s.recommended_action                                               AS complaint_risk_action,
  ROUND(100 * ev.ev_probability, 1)                                  AS ev_probability_pct,
  CAST(ev.ev_likely_flag AS BOOLEAN)                                 AS ev_likely_flag,
  CAST(ev.has_ev_label AS BOOLEAN)                                   AS ev_on_record,
  REPLACE(sp.service_address, CHAR(0), '')                           AS service_address,
  sp.service_city,
  sp.service_state,
  sp.service_zip,
  p.county,
  p.building_subtype,
  p.sqft,
  p.year_built,
  p.heating_fuel,
  p.envelope_quality,
  -- 0, never NULL, for an account with no current premise.
  COALESCE(lk.current_premises, 0)                                   AS current_premises,
  COALESCE(lk.current_accounts, 0)                                   AS current_accounts,
  REPLACE(hy.parent_org_name, CHAR(0), '')                           AS parent_org_name,
  b.source_version,
  b.built_at
FROM acct
JOIN ${source_schema}.dim_account a             ON a.account_id = acct.account_id
LEFT JOIN ${source_schema}.dim_customer c       ON c.customer_id = acct.customer_id
LEFT JOIN ${source_schema}.dim_premise p        ON p.premise_id = acct.premise_id
LEFT JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = acct.premise_id AND sp.is_primary_service_point
LEFT JOIN cur_link cl                           ON cl.account_id = acct.account_id
LEFT JOIN prior_occ po                          ON po.premise_id = acct.premise_id
LEFT JOIN site_usage su                         ON su.account_id = acct.account_id
LEFT JOIN peer pr                               ON pr.peer_building_subtype = p.building_subtype
                                               AND pr.peer_sqft_band = p.sqft_band
LEFT JOIN linkage lk                            ON lk.customer_id = acct.customer_id
LEFT JOIN hierarchy hy                          ON hy.customer_id = acct.customer_id
LEFT JOIN ${source_schema}.ml_complaint_risk_scores s ON s.customer_id = acct.customer_id
LEFT JOIN ${source_schema}.ml_ev_detection_predictions ev ON ev.customer_id = acct.customer_id
CROSS JOIN ${source_schema}.serving_build b;
