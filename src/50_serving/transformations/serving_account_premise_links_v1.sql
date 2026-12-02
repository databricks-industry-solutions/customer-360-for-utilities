-- Contract: serving_account_premise_links_v1_src
-- Key: account_link_key (STRING = account_number|account_premise_link_id, or
-- account_number|- for an account with no premise link). Grain: one row per
-- account-premise link of a customer's accounts, current and closed, plus one
-- row for an account with no link.
-- Temporal: full history.
-- Read by: GET /api/entity/customer/:account_number/accounts →
-- `accounts_premises`; its premises scope the tab's meter history.
-- Sources: dim_account, dim_customer, bridge_account_premise, dim_premise,
-- dim_service_point; serving_build.
-- Columns (classification):
--   public: account_link_key, account_group, account_status, rate_display_name,
--     account_premise_link_id, link_start_date, link_end_date, is_current,
--     tenancy_type, link_termination_reason, source_version, built_at
--   sensitive: customer_number, account_number, parent_account_number,
--     premise_id, premise_number, service_address, service_city, service_state

CREATE OR REFRESH MATERIALIZED VIEW serving_account_premise_links_v1_src
COMMENT 'One row per premise link of an account (or one per unlinked account), current and closed, synced to Lakebase.'
AS
SELECT
  CONCAT(a.account_number, '|', COALESCE(CAST(l.account_premise_link_id AS STRING), '-')) AS account_link_key,
  c.customer_number,
  a.account_number,
  a.account_group,
  parent.account_number          AS parent_account_number,
  a.current_status               AS account_status,
  a.rate_display_name,
  l.account_premise_link_id,
  l.premise_id,
  p.premise_number,
  REPLACE(sp.service_address, CHAR(0), '') AS service_address,
  sp.service_city,
  sp.service_state,
  l.link_start_date,
  l.link_end_date,
  l.is_current,
  l.tenancy_type,
  l.link_termination_reason,
  b.source_version,
  b.built_at
FROM ${source_schema}.dim_account a
JOIN ${source_schema}.dim_customer c          ON c.customer_id = a.customer_id
LEFT JOIN ${source_schema}.dim_account parent ON parent.account_id = a.parent_account_id
LEFT JOIN ${source_schema}.bridge_account_premise l ON l.account_id = a.account_id
LEFT JOIN ${source_schema}.dim_premise p      ON p.premise_id = l.premise_id
LEFT JOIN ${source_schema}.dim_service_point sp ON sp.premise_id = l.premise_id AND sp.is_primary_service_point
CROSS JOIN ${source_schema}.serving_build b;
