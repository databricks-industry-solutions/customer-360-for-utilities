-- Contract: serving_customer_tenancies_v1_src
-- Key: tenancy_key (STRING, a hash of the row). Grain: one row per distinct
-- (customer, premise, account, validity window) in hierarchy_version — every
-- premise and account a customer has ever held, with when.
-- Temporal: full history; valid_to null = open.
-- Read by: GET /api/entity/customer/:account_number — the customer outage
-- list (impacts inside a window), timeline (premises ever held; the event's
-- account is one of the customer's) and active outage (current windows).
-- Sources: hierarchy_version, dim_customer, dim_premise; serving_build.
-- Columns (classification):
--   public: tenancy_key, valid_from, valid_to, is_current, source_version, built_at
--   sensitive: customer_number, premise_number, account_id

CREATE OR REFRESH MATERIALIZED VIEW serving_customer_tenancies_v1_src
COMMENT 'One row per distinct customer, premise, account and validity window in the service hierarchy, synced to Lakebase.'
AS
WITH t AS (
  SELECT DISTINCT customer_id, premise_id, account_id, valid_from, valid_to, is_current
  FROM ${source_schema}.hierarchy_version
)
SELECT
  md5(to_json(named_struct('c', t.customer_id, 'p', t.premise_id, 'a', t.account_id,
                           'f', t.valid_from, 't', t.valid_to, 'i', t.is_current))) AS tenancy_key,
  c.customer_number,
  p.premise_number,
  t.account_id,
  t.valid_from,
  t.valid_to,
  t.is_current,
  b.source_version,
  b.built_at
FROM t
JOIN ${source_schema}.dim_customer c ON c.customer_id = t.customer_id
JOIN ${source_schema}.dim_premise p  ON p.premise_id = t.premise_id
CROSS JOIN ${source_schema}.serving_build b;
