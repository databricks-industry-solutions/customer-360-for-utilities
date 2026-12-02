-- Premise attribute history — selective SCD Type 2.
-- GRAIN: one row per (premise_id, valid_from). Tracks only operationally
-- meaningful changes: service status, service class, and building
-- classification. Does NOT version geometry, source-refresh timestamps,
-- or every enriched attribute — those change when a reference dataset is
-- reprocessed, not because a utility relationship changed.
--
-- This table is deliberately NOT joined into hierarchy_version. Its purpose
-- is point-in-time premise-attribute lookup; adding it to hierarchy_version
-- would multiply that spine's rows by every premise attribute change. That
-- isolation is guaranteed at any scale by the hierarchy_version uniqueness
-- contract assertions (pk_unique_hierarchy_version + hv_natural_key_unique):
-- a premise-history join would fan the spine into duplicate natural keys,
-- which those checks catch.
--
-- The synthetic fixture produces two change categories:
--   • service_status change (one premise goes from 'active' to 'inactive',
--     then back — e.g., a vacancy or build/tear-down). The re-activation
--     opens a new row (valid_from = reactivation_date) so the history carries
--     three rows: original active, inactive interval, current active.
--   • classification change (one premise changes primary_occupancy, e.g.,
--     a residential property converted to small commercial).
-- These two premises are chosen deterministically and land within the display
-- window so the history is visible to demo queries.
--
-- KEYS:
--   premise_history_id   BIGINT durable surrogate (xxhash64 of
--                        premise_id + valid_from).
--   premise_id           BIGINT FK into dim_premise.

CREATE OR REFRESH MATERIALIZED VIEW dim_premise_history (
  premise_history_id  BIGINT    NOT NULL PRIMARY KEY,
  premise_id          BIGINT    NOT NULL,
  valid_from          DATE      NOT NULL,
  valid_to            DATE,
  is_current          BOOLEAN   NOT NULL,
  -- Service status change category: 'active' | 'inactive' | 'demolished'
  service_status      STRING,
  service_class       STRING,
  primary_occupancy   STRING,
  building_subtype    STRING,
  _ingested_at        TIMESTAMP,
  CONSTRAINT fk_dph_premise FOREIGN KEY (premise_id) REFERENCES dim_premise (premise_id) NOT ENFORCED RELY
)
COMMENT 'One row per premise per attribute version: service status, service class and building classification, with the dates each version was in effect.'
AS

WITH

-- The display window (from ${as_of_date} / ${history_months}, never
-- hardcoded): its first day and its length in days. Each fixture's change
-- date is the first of the month a fixed fraction of the way through it.
display_window AS (
  SELECT
    DATE_ADD(ADD_MONTHS(DATE'${as_of_date}', -CAST('${history_months}' AS INT)), 1) AS window_start,
    DATEDIFF(
      DATE'${as_of_date}',
      DATE_ADD(ADD_MONTHS(DATE'${as_of_date}', -CAST('${history_months}' AS INT)), 1)
    )                                                                      AS window_days
),

-- ── Fixture: service_status change ───────────────────────────────────────────
--
-- One deterministic residential premise goes inactive for a period in the
-- middle third of the display window, then re-activates. Produces three rows:
-- (1) original active from 1900 to inactivation_date
-- (2) inactive from inactivation_date to reactivation_date
-- (3) current active from reactivation_date

status_showcase_premise AS (
  SELECT
    b.premise_id,
    TRUNC(DATE_ADD(w.window_start, CAST(w.window_days / 5 AS INT)), 'MM')     AS inactivation_date,
    TRUNC(DATE_ADD(w.window_start, CAST(w.window_days * 2 / 5 AS INT)), 'MM') AS reactivation_date,
    b.primary_occupancy,
    b.building_subtype
  FROM (
    SELECT
      *,
      ROW_NUMBER() OVER (
        ORDER BY abs(xxhash64(CONCAT(premise_number, 'status_history_pick')))
      )                                                                       AS rn
    FROM dim_premise
    WHERE occupancy_class = 'Residential'
  ) b
  CROSS JOIN display_window w
  WHERE b.rn = 1
),

status_rows AS (
  -- Row 1: original active interval.
  SELECT
    premise_id,
    DATE'1900-01-01'    AS valid_from,
    inactivation_date   AS valid_to,
    false               AS is_current,
    'active'            AS service_status,
    'Residential'       AS service_class,
    primary_occupancy,
    building_subtype
  FROM status_showcase_premise
  UNION ALL
  -- Row 2: inactive interval.
  SELECT
    premise_id,
    inactivation_date   AS valid_from,
    reactivation_date   AS valid_to,
    false               AS is_current,
    'inactive'          AS service_status,
    'Residential'       AS service_class,
    primary_occupancy,
    building_subtype
  FROM status_showcase_premise
  UNION ALL
  -- Row 3: current active interval (open-ended).
  SELECT
    premise_id,
    reactivation_date   AS valid_from,
    CAST(NULL AS DATE)  AS valid_to,
    true                AS is_current,
    'active'            AS service_status,
    'Residential'       AS service_class,
    primary_occupancy,
    building_subtype
  FROM status_showcase_premise
),

-- ── Fixture: classification change ───────────────────────────────────────────
--
-- One deterministic residential premise transitions to small commercial
-- mid-window (e.g., a home converted to a professional office). Produces two
-- rows: original residential, then current commercial. The changeover date
-- lands in the latter half of the display window.

classification_showcase_premise AS (
  SELECT
    b.premise_id,
    TRUNC(DATE_ADD(w.window_start, CAST(w.window_days * 3 / 5 AS INT)), 'MM') AS conversion_date
  FROM (
    SELECT
      premise_id,
      ROW_NUMBER() OVER (
        ORDER BY abs(xxhash64(CONCAT(premise_number, 'class_history_pick')))
      )                                                                    AS rn
    FROM dim_premise
    WHERE occupancy_class = 'Residential'
  ) b
  CROSS JOIN display_window w
  WHERE b.rn = 2  -- different premise from status showcase
),

classification_rows AS (
  -- Row 1: original residential classification.
  SELECT
    premise_id,
    DATE'1900-01-01'    AS valid_from,
    conversion_date     AS valid_to,
    false               AS is_current,
    'active'            AS service_status,
    'Residential'       AS service_class,
    'Single-Family Detached' AS primary_occupancy,
    'Single-Family Detached' AS building_subtype
  FROM classification_showcase_premise
  UNION ALL
  -- Row 2: reclassified as small commercial (open-ended).
  SELECT
    premise_id,
    conversion_date     AS valid_from,
    CAST(NULL AS DATE)  AS valid_to,
    true                AS is_current,
    'active'            AS service_status,
    'Commercial'        AS service_class,
    'SmallOffice'       AS primary_occupancy,
    'SmallOffice'       AS building_subtype
  FROM classification_showcase_premise
),

-- ── Default: one current row for every other premise ─────────────────────────
--
-- Every premise not in a fixture set gets a single open-ended active row so
-- queries can always find a current premise-history record without a gap.

fixture_premise_ids AS (
  SELECT premise_id FROM status_showcase_premise
  UNION ALL
  SELECT premise_id FROM classification_showcase_premise
),

default_rows AS (
  SELECT
    p.premise_id,
    DATE'1900-01-01'                                                       AS valid_from,
    CAST(NULL AS DATE)                                                     AS valid_to,
    true                                                                   AS is_current,
    'active'                                                               AS service_status,
    CASE
      WHEN p.occupancy_class = 'Residential' THEN 'Residential'
      ELSE 'Commercial'
    END                                                                    AS service_class,
    p.primary_occupancy,
    p.building_subtype
  FROM dim_premise p
  WHERE p.premise_id NOT IN (SELECT premise_id FROM fixture_premise_ids)
),

all_rows AS (
  SELECT premise_id, valid_from, valid_to, is_current, service_status, service_class, primary_occupancy, building_subtype FROM status_rows
  UNION ALL
  SELECT premise_id, valid_from, valid_to, is_current, service_status, service_class, primary_occupancy, building_subtype FROM classification_rows
  UNION ALL
  SELECT premise_id, valid_from, valid_to, is_current, service_status, service_class, primary_occupancy, building_subtype FROM default_rows
)

SELECT
  abs(xxhash64(CONCAT(
    CAST(premise_id AS STRING), '_',
    CAST(valid_from AS STRING)
  )))                                                                      AS premise_history_id,
  premise_id,
  valid_from,
  valid_to,
  is_current,
  service_status,
  service_class,
  primary_occupancy,
  building_subtype,
  current_timestamp()                                                      AS _ingested_at
FROM all_rows;
