-- Contract: serving_map_premise_program_v1_src
-- Key: premise_program_key (STRING = premise_id|program_id). Grain: one row
-- per occupied premise (as serving_map_premise_v1_src) × program where the current
-- customer is enrolled, the premise is enrolled, or the premise has the DER
-- device the program targets. Absent = none of the three.
-- Temporal: enrollments with status active/completed and DER as of the build.
-- Read by: GET /api/map/territory → the browser's program layers
-- (exec_map_program_cells.sql: customer- vs premise-grain enrolment) and the
-- program dots (geniePlugin buildProgramAdoption: is_enrolled, has_der).
-- Eligibility (customer_class = the program's customer_segment) is derived in
-- the browser from serving_program_reference_v1_src, so it isn't stored here.
-- Sources: serving_map_premise_v1_src, dim_program,
-- fact_program_enrollment, fact_der_adoption; serving_build.
-- Columns (classification): all public.

CREATE OR REFRESH MATERIALIZED VIEW serving_map_premise_program_v1_src
COMMENT 'One row per occupied premise and program it or its current customer is enrolled in, or whose DER device it has, synced to Lakebase for the browser map.'
AS
WITH occupied AS (
  -- The territory's premises and their current customer (one definition).
  SELECT premise_id, CAST(customer_id AS BIGINT) AS customer_id FROM serving_map_premise_v1_src
),
-- The DER device each program targets: geniePlugin buildProgramAdoption's CASE.
program_der AS (
  SELECT program_id,
    CASE
      WHEN program_id IN ('PRG-EV-CHARGER','PRG-TOU-EV') OR program_name ILIKE '%EV%'         THEN 'EV'
      WHEN program_id IN ('PRG-HP-REBATE','PRG-HPWH')    OR program_name ILIKE '%heat pump%'  THEN 'HEAT_PUMP'
      WHEN program_id IN ('PRG-SMART-TSTAT','PRG-BYOT')  OR program_name ILIKE '%thermostat%' THEN 'SMART_TSTAT'
      WHEN program_name ILIKE '%solar%' OR program_name ILIKE '%PV%'                          THEN 'PV'
      ELSE NULL
    END AS der_device_type
  FROM ${source_schema}.dim_program
),
active AS (
  SELECT customer_id, premise_id, program_id
  FROM ${source_schema}.fact_program_enrollment
  WHERE enrollment_status IN ('active', 'completed')
),
customer_enrolled AS (
  SELECT DISTINCT o.premise_id, a.program_id
  FROM occupied o JOIN active a ON a.customer_id = o.customer_id
),
premise_enrolled AS (
  SELECT DISTINCT o.premise_id, a.program_id
  FROM occupied o JOIN active a ON a.premise_id = o.premise_id
),
has_der AS (
  SELECT DISTINCT o.premise_id, p.program_id
  FROM occupied o
  JOIN ${source_schema}.fact_der_adoption d ON d.premise_id = o.premise_id
  JOIN program_der p ON p.der_device_type = d.device_type
),
keys AS (
  SELECT premise_id, program_id FROM customer_enrolled
  UNION
  SELECT premise_id, program_id FROM premise_enrolled
  UNION
  SELECT premise_id, program_id FROM has_der
)
SELECT
  CONCAT(CAST(k.premise_id AS STRING), '|', k.program_id) AS premise_program_key,
  k.premise_id,
  k.program_id,
  (ce.premise_id IS NOT NULL) AS customer_enrolled,
  (pe.premise_id IS NOT NULL) AS premise_enrolled,
  (hd.premise_id IS NOT NULL) AS has_der,
  b.source_version,
  b.built_at
FROM keys k
LEFT JOIN customer_enrolled ce ON ce.premise_id = k.premise_id AND ce.program_id = k.program_id
LEFT JOIN premise_enrolled  pe ON pe.premise_id = k.premise_id AND pe.program_id = k.program_id
LEFT JOIN has_der           hd ON hd.premise_id = k.premise_id AND hd.program_id = k.program_id
CROSS JOIN ${source_schema}.serving_build b;
