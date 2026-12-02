-- Picks the fixture entities in app/tests/fixtures/test_entities.json: a few
-- premises/customers/owners per edge case.
-- Run by scripts/perf/find_fixtures.py. Deterministic: every category orders by
-- its natural key, so a re-run on unchanged data picks the same entities.
--
-- Output: one row per fixture —
--   category, premise_number, account_number, customer_number, owner_number,
--   service_point_number (the premise's lowest), customer_name (commercial_parent only)
-- Any key can be NULL (a commercial_parent has no premise or account; a vacant
-- premise has no current account).

WITH
cur AS (
  SELECT b.premise_id, b.account_id, b.customer_id, b.tenancy_type
  FROM {{catalog}}.{{schema}}.bridge_account_premise b
  WHERE b.is_current
),
cur_one AS (
  -- One current account per premise, so a fixture row never fans out. A real
  -- occupant wins over a landlord-held 'vacant' placeholder link; then lowest
  -- account_id. So tenancy_type = 'vacant' here means no real occupant.
  SELECT * FROM cur
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY premise_id
    ORDER BY CASE WHEN tenancy_type = 'vacant' THEN 1 ELSE 0 END, account_id) = 1
),
keyed AS (
  -- Every premise with its current account/customer keys (NULL when vacant).
  -- A 'vacant' placeholder link belongs to the landlord, not an occupant: its
  -- account/customer keys are dropped here so NO category hands them to
  -- customer-drawer tests as if they were the occupant's.
  SELECT p.premise_id, p.premise_number,
         CASE WHEN c.tenancy_type = 'vacant' THEN NULL ELSE c.account_id END AS account_id,
         CASE WHEN c.tenancy_type = 'vacant' THEN NULL ELSE a.account_number END AS account_number,
         CASE WHEN c.tenancy_type = 'vacant' THEN NULL ELSE c.customer_id END AS customer_id,
         CASE WHEN c.tenancy_type = 'vacant' THEN NULL ELSE cu.customer_number END AS customer_number,
         cu.customer_type, c.tenancy_type,
         spn.service_point_number
  FROM {{catalog}}.{{schema}}.dim_premise p
  LEFT JOIN cur_one c ON c.premise_id = p.premise_id
  LEFT JOIN (SELECT premise_id, MIN(service_point_number) AS service_point_number
             FROM {{catalog}}.{{schema}}.dim_service_point GROUP BY premise_id) spn
    ON spn.premise_id = p.premise_id
  LEFT JOIN {{catalog}}.{{schema}}.dim_account a ON a.account_id = c.account_id
  LEFT JOIN {{catalog}}.{{schema}}.dim_customer cu ON cu.customer_id = c.customer_id
),
sp_counts AS (
  SELECT premise_id, COUNT(*) AS n_sp
  FROM {{catalog}}.{{schema}}.dim_service_point
  GROUP BY premise_id
),
cust_prem_counts AS (
  SELECT customer_id, COUNT(DISTINCT premise_id) AS n_cur_premises
  FROM cur
  GROUP BY customer_id
),
prior_occ AS (
  SELECT premise_id
  FROM {{catalog}}.{{schema}}.bridge_account_premise
  WHERE NOT is_current AND (tenancy_type IS NULL OR tenancy_type != 'vacant')
  GROUP BY premise_id
),
movers AS (
  -- Customers who held a premise they no longer hold (relocation).
  SELECT customer_id
  FROM {{catalog}}.{{schema}}.hierarchy_version
  GROUP BY customer_id
  HAVING COUNT(DISTINCT premise_id) > COUNT(DISTINCT CASE WHEN is_current THEN premise_id END)
     AND COUNT(DISTINCT CASE WHEN is_current THEN premise_id END) > 0
),
prior_premise_bills AS (
  -- Accounts that MOVED and still have bills from the old premise — the case
  -- where the customer and premise drawers' bills pick different peer benchmarks. The bill's premise must be a closed
  -- tenancy of the same account, and the account must hold exactly one current
  -- premise (so a multi-site account billing at two current sites isn't
  -- mistaken for a mover).
  SELECT DISTINCT cb.account_id
  FROM {{catalog}}.{{schema}}.fact_customer_billing cb
  JOIN {{catalog}}.{{schema}}.dim_service_point sp ON sp.service_point_id = cb.service_point_id
  JOIN {{catalog}}.{{schema}}.account_current_premise acp ON acp.account_id = cb.account_id
  JOIN {{catalog}}.{{schema}}.bridge_account_premise old
    ON old.account_id = cb.account_id AND old.premise_id = sp.premise_id AND NOT old.is_current
  WHERE sp.premise_id != acp.premise_id
    AND cb.account_id IN (SELECT account_id FROM cur GROUP BY account_id
                          HAVING COUNT(DISTINCT premise_id) = 1)
),
out_now AS (
  SELECT DISTINCT premise_id
  FROM {{catalog}}.{{schema}}.fact_active_outage_customer_impact
  WHERE still_out
),
owners AS (
  SELECT bpo.party_id, bpo.basis, COUNT(DISTINCT bpo.premise_id) AS n_owned
  FROM {{catalog}}.{{schema}}.bridge_premise_owner bpo
  WHERE bpo.is_current
  GROUP BY bpo.party_id, bpo.basis
),
picks AS (
  SELECT 'plain_residential' AS category, k.premise_number, k.account_number, k.customer_number,
         CAST(NULL AS STRING) AS owner_number, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, '')) AS sort_key
  FROM keyed k
  JOIN sp_counts s ON s.premise_id = k.premise_id AND s.n_sp = 1
  JOIN cust_prem_counts cp ON cp.customer_id = k.customer_id AND cp.n_cur_premises = 1
  WHERE k.customer_type = 'residential' AND k.tenancy_type = 'owner_occupied'

  UNION ALL
  SELECT 'vacant_premise', k.premise_number, NULL, NULL, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, ''))
  FROM keyed k
  WHERE k.account_id IS NULL OR k.tenancy_type = 'vacant'

  UNION ALL
  SELECT 'multi_site_chain', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', LPAD(CAST(1000000 - cp.n_cur_premises AS STRING), 7, '0'), COALESCE(k.customer_number, ''), COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN cust_prem_counts cp ON cp.customer_id = k.customer_id AND cp.n_cur_premises > 1
  WHERE k.customer_type = 'commercial_chain'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY k.customer_id ORDER BY k.premise_number) = 1

  UNION ALL
  SELECT 'second_home_residential', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.customer_number, ''), COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN cust_prem_counts cp ON cp.customer_id = k.customer_id AND cp.n_cur_premises > 1
  WHERE k.customer_type = 'residential'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY k.customer_id ORDER BY k.premise_number) = 1

  UNION ALL
  SELECT 'commercial_parent', NULL, NULL, c.customer_number, NULL, NULL,
         CONCAT_WS('|', LPAD(CAST(1000000 - c.n_premises_portfolio AS STRING), 7, '0'), COALESCE(c.customer_number, ''))
  FROM {{catalog}}.{{schema}}.dim_customer c
  WHERE c.customer_type = 'commercial_parent' AND c.customer_name IS NOT NULL

  UNION ALL
  SELECT 'landlord_portfolio', NULL, NULL, NULL, c.customer_number, NULL,
         CONCAT_WS('|', LPAD(CAST(1000000 - o.n_owned AS STRING), 7, '0'), COALESCE(c.customer_number, ''))
  FROM owners o
  JOIN {{catalog}}.{{schema}}.dim_customer c ON c.customer_id = o.party_id
  WHERE o.basis = 'landlord_agreement' AND o.n_owned > 1

  UNION ALL
  -- A chain's consolidated-billing owner, and a single owner-occupied home:
  -- the owner drawer's other two bases.
  SELECT 'owner_pays_portfolio', NULL, NULL, NULL, c.customer_number, NULL,
         CONCAT_WS('|', LPAD(CAST(1000000 - o.n_owned AS STRING), 7, '0'), COALESCE(c.customer_number, ''))
  FROM owners o
  JOIN {{catalog}}.{{schema}}.dim_customer c ON c.customer_id = o.party_id
  WHERE o.basis = 'owner_pays'

  UNION ALL
  SELECT 'owner_occupied_owner', NULL, NULL, NULL, c.customer_number, NULL,
         COALESCE(c.customer_number, '')
  FROM owners o
  JOIN {{catalog}}.{{schema}}.dim_customer c ON c.customer_id = o.party_id
  WHERE o.basis = 'owner_occupied' AND o.n_owned = 1

  UNION ALL
  SELECT 'sub_metered', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', LPAD(CAST(1000000 - s.n_sp AS STRING), 7, '0'), COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN sp_counts s ON s.premise_id = k.premise_id AND s.n_sp > 1

  UNION ALL
  SELECT 'turnover_premise', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN prior_occ po ON po.premise_id = k.premise_id
  WHERE k.account_id IS NOT NULL

  UNION ALL
  SELECT 'mover', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.customer_number, ''), COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN movers m ON m.customer_id = k.customer_id
  QUALIFY ROW_NUMBER() OVER (PARTITION BY k.customer_id ORDER BY k.premise_number) = 1

  UNION ALL
  SELECT 'bills_at_prior_premise', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.account_number, ''))
  FROM keyed k
  JOIN prior_premise_bills ppb ON ppb.account_id = k.account_id

  UNION ALL
  SELECT 'active_outage', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN out_now o ON o.premise_id = k.premise_id
  WHERE k.account_id IS NOT NULL

  UNION ALL
  SELECT 'pv_detected', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN {{catalog}}.{{schema}}.ml_pv_detection_predictions pv
    ON pv.customer_id = k.customer_id AND pv.pv_likely_flag = 1
  JOIN cust_prem_counts cp ON cp.customer_id = k.customer_id AND cp.n_cur_premises = 1

  UNION ALL
  SELECT 'ev_detected', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, ''))
  FROM keyed k
  JOIN {{catalog}}.{{schema}}.ml_ev_detection_predictions ev
    ON ev.customer_id = k.customer_id AND ev.ev_likely_flag = 1
  JOIN cust_prem_counts cp ON cp.customer_id = k.customer_id AND cp.n_cur_premises = 1

  UNION ALL
  -- Field work orders are sparse; without this no fixture exercised the
  -- premise drawer's work-order panel.
  SELECT 'work_orders', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.premise_number, ''))
  FROM keyed k
  WHERE EXISTS (SELECT 1 FROM {{catalog}}.{{schema}}.fact_work_order wo WHERE wo.premise_id = k.premise_id)

  UNION ALL
  -- An account whose status changed (the Accounts tab's profile changes),
  -- also rare enough that no other category reliably has one.
  SELECT 'profile_changes', k.premise_number, k.account_number, k.customer_number, NULL, k.service_point_number,
         CONCAT_WS('|', COALESCE(k.account_number, ''))
  FROM keyed k
  WHERE k.account_id IN (
    SELECT account_id FROM {{catalog}}.{{schema}}.dim_account_history
    GROUP BY account_id HAVING COUNT(DISTINCT current_status) > 1)
),
ranked AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY category ORDER BY sort_key) AS rn
  FROM picks
)
SELECT r.category, r.premise_number, r.account_number, r.customer_number, r.owner_number,
       r.service_point_number,
       -- The org name, so the e2e suite can find a commercial_parent by search.
       pc.customer_name
FROM ranked r
LEFT JOIN {{catalog}}.{{schema}}.dim_customer pc
  ON r.category = 'commercial_parent' AND pc.customer_number = r.customer_number
WHERE r.rn <= CASE WHEN r.category IN ('commercial_parent', 'landlord_portfolio', 'active_outage',
                                    'pv_detected', 'ev_detected', 'work_orders', 'profile_changes',
                                    'owner_occupied_owner') THEN 1 ELSE 2 END
ORDER BY r.category, r.rn
