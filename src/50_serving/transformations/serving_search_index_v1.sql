-- Contract: serving_search_index_v1_src
-- Key: search_key (STRING = 'account:' || account_number, or 'org:' ||
-- customer_number for a commercial_parent).
-- Grain: one row per account currently linked to a premise (with a service
-- point and a location), plus one per named commercial_parent org.
-- Temporal: current links (bridge_account_premise.is_current) as of the build.
-- Read by: GET /api/search?q= (the top-bar search).
-- Sources: bridge_account_premise, dim_account, dim_customer, dim_premise,
-- dim_service_point, dim_premise_h3; serving_build.
-- Columns (classification):
--   public: search_key, customer_class, engagement_tier, payment_stressed_flag,
--     high_user_flag, churn_risk_band, recent_complaint_count_90d,
--     recent_outage_minutes_90d, portfolio_premise_count, source_version, built_at
--   sensitive: account_number, customer_number, customer_name, service_address,
--     service_city, county, latitude, longitude, search_text
--
-- search_text is the lower-cased searchable fields (account number, address,
-- city, name) joined by U+001F, which a search term can't contain, so a
-- substring of search_text is a substring of one field. Ranking reads the fields themselves.

CREATE OR REFRESH MATERIALIZED VIEW serving_search_index_v1_src
COMMENT 'One row per searchable account or commercial parent org, for the top-bar search, synced to Lakebase.'
AS
WITH premise_base AS (
  SELECT
    CONCAT('account:', a.account_number)      AS search_key,
    a.account_number,
    c.customer_number,
    c.customer_class,
    c.customer_name,
    REPLACE(sp.service_address, CHAR(0), '')  AS service_address,
    sp.service_city,
    pr.county,
    c.engagement_tier,
    c.payment_stressed_flag,
    c.high_user_flag,
    c.churn_risk_band,
    c.recent_complaint_count_90d,
    c.recent_outage_minutes_90d,
    CAST(NULL AS BIGINT)                      AS portfolio_premise_count,
    h3.latitude,
    h3.longitude
  FROM ${source_schema}.bridge_account_premise b
  JOIN ${source_schema}.dim_account a     ON a.account_id = b.account_id
  JOIN ${source_schema}.dim_customer c    ON c.customer_id = b.customer_id
  JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = b.premise_id AND sp.is_primary_service_point
  JOIN ${source_schema}.dim_premise pr    ON pr.premise_id = b.premise_id
  JOIN ${source_schema}.dim_premise_h3 h3 ON h3.premise_id = b.premise_id
  WHERE b.is_current
),
parent_base AS (
  SELECT
    CONCAT('org:', c.customer_number)         AS search_key,
    CAST(NULL AS STRING)                      AS account_number,
    c.customer_number,
    c.customer_class,
    c.customer_name,
    CAST(NULL AS STRING)                      AS service_address,
    CAST(NULL AS STRING)                      AS service_city,
    CAST(NULL AS STRING)                      AS county,
    c.engagement_tier,
    c.payment_stressed_flag,
    c.high_user_flag,
    c.churn_risk_band,
    c.recent_complaint_count_90d,
    c.recent_outage_minutes_90d,
    c.n_premises_portfolio                    AS portfolio_premise_count,
    CAST(NULL AS DOUBLE)                      AS latitude,
    CAST(NULL AS DOUBLE)                      AS longitude
  FROM ${source_schema}.dim_customer c
  WHERE c.customer_type = 'commercial_parent'
    AND c.customer_name IS NOT NULL
),
all_base AS (
  SELECT * FROM premise_base
  UNION ALL
  SELECT * FROM parent_base
)
SELECT
  x.*,
  LOWER(CONCAT_WS(CHAR(31), x.account_number, x.service_address, x.service_city, x.customer_name)) AS search_text,
  b.source_version,
  b.built_at
FROM all_base x
CROSS JOIN ${source_schema}.serving_build b;
