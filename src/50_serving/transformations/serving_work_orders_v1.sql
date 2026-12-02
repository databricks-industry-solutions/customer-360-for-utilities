-- Contract: serving_work_orders_v1_src
-- Key: work_order_id (STRING). Grain: one row per field-service work order at
-- a premise. customer_number is null when no customer was resolved.
-- Temporal: full history.
-- Read by: GET /api/entity/premise/:premise_number → `work_orders`.
-- Sources: fact_work_order, dim_premise, dim_customer; serving_build.
-- Columns (classification):
--   public: work_order_id, work_type, status, priority, created_at,
--     scheduled_at, completed_at, source_version, built_at
--   sensitive: premise_number, customer_number

CREATE OR REFRESH MATERIALIZED VIEW serving_work_orders_v1_src
COMMENT 'One row per field-service work order at a premise, synced to Lakebase.'
AS
SELECT
  wo.work_order_id,
  p.premise_number,
  wo.work_type,
  wo.status,
  wo.priority,
  wo.created_at,
  wo.scheduled_at,
  wo.completed_at,
  c.customer_number,
  b.source_version,
  b.built_at
FROM ${source_schema}.fact_work_order wo
JOIN ${source_schema}.dim_premise p       ON p.premise_id = wo.premise_id
LEFT JOIN ${source_schema}.dim_customer c ON c.customer_id = wo.customer_id
CROSS JOIN ${source_schema}.serving_build b;
