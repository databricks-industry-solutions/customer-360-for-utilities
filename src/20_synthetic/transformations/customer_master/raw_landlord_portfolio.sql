-- Landlord portfolio fixture: one named landlord party that owns exactly
-- 10 existing residential premises. Two of them carry fixture episodes so
-- the ownership and occupancy paths have something to exercise:
--   rn = 1  vacancy showcase: a historical vacancy where the landlord itself
--           was briefly the billing party (basis='landlord_agreement' in
--           bridge_premise_owner).
--   rn = 2  divestiture showcase: the premise was sold. bridge_premise_owner
--           closes the landlord edge at divestiture_date and opens a
--           successor edge for the buyer.
-- The owner_pays and owner_occupied edges are derived from already-curated
-- tables and need no new raw data.
--
-- Reads only raw_premises (not raw_premise_customer_map or raw_customer), so
-- it sits ahead of raw_customer in the DAG and does not change the
-- current-customer assignment. It only adds a parallel ownership fact for
-- premises that are already generated as ordinary residential premises.
--
-- Selection is a deterministic top-10 by hash rank (not a % threshold), so
-- the portfolio is exactly 10 premises at any sample size, and re-runs with
-- the same seed pick the same premises. Read by raw_customer,
-- raw_customer_account, raw_account_premise_link and bridge_premise_owner.

CREATE OR REFRESH MATERIALIZED VIEW raw_landlord_portfolio (
  CONSTRAINT non_null_premise_id EXPECT (premise_id IS NOT NULL),
  CONSTRAINT non_null_owner_id   EXPECT (owner_customer_id IS NOT NULL)
)
COMMENT 'One row per residential premise owned by the demo landlord, marking the one used for the vacancy story and the one sold during the window.'
AS

WITH pool AS (
  SELECT
    premise_id,
    ROW_NUMBER() OVER (ORDER BY abs(xxhash64(premise_id, 'landlord_hero_pick', ${random_seed}))) AS rn
  FROM raw_premises
  WHERE occupancy_class = 'Residential'
)

SELECT
  premise_id,
  md5('LANDLORD_HERO_PARTY') AS owner_customer_id,
  rn = 1                     AS is_vacancy_showcase,
  rn = 2                     AS is_divestiture_showcase,
  -- Divestiture (property sale) date. Derived from ${as_of_date} minus
  -- ${history_months}, NOT a hardcoded year: a literal anchor drifts past
  -- as_of_date whenever the window moves, which would leave the demo showing
  -- a sale in its own future. Placed in the middle third of the display
  -- window so both the closed landlord edge and the buyer's successor edge
  -- are visible inside the window.
  DATE_ADD(
    DATE_ADD(ADD_MONTHS(DATE'${as_of_date}', -CAST('${history_months}' AS INT)), 1),
    CAST(
      DATEDIFF(
        DATE'${as_of_date}',
        DATE_ADD(ADD_MONTHS(DATE'${as_of_date}', -CAST('${history_months}' AS INT)), 1)
      ) / 3
      + abs(xxhash64(premise_id, 'divestiture_date', ${random_seed}))
        % CAST(
            DATEDIFF(
              DATE'${as_of_date}',
              DATE_ADD(ADD_MONTHS(DATE'${as_of_date}', -CAST('${history_months}' AS INT)), 1)
            ) / 3 AS INT)
      AS INT)
  )                          AS divestiture_date,
  current_timestamp()        AS _ingested_at
FROM pool
WHERE rn <= 10;
