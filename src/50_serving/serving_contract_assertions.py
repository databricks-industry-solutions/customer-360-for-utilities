# Databricks notebook source
# MAGIC %md
# MAGIC # Serving Contract Assertions — customer_360
# MAGIC
# MAGIC Gate between `pipe_serving` and the Lakebase sync. The serving views are the app's published
# MAGIC contracts, so a broken key or a fan-out must stop the job before it
# MAGIC reaches Postgres.
# MAGIC
# MAGIC Checks, for every table in `serving_manifest.json`:
# MAGIC - primary key non-null and unique (the sync's Postgres primary key);
# MAGIC - one `source_version`, the same in every table and in `serving_build`;
# MAGIC
# MAGIC plus row-count reconciliation to the curated sources (no fan-out, no
# MAGIC dropped rows) and the current-vs-history rules the drawers rely on.
# MAGIC
# MAGIC Each check returns **one row, one integer column** = the violation count
# MAGIC (same harness as `src/30_curated/contract_assertions.py`). All run
# MAGIC before the gate raises, so one run reports every violation.
# MAGIC `seed_violation=true` confirms the gate fails.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "customer_360")
dbutils.widgets.text("seed_violation", "false")

import json
import os
import re
from dataclasses import dataclass
from typing import List

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")
_COL = re.compile(r"^[a-z_][a-z0-9_]*$")


def _check_id(value, label):
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check_id(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check_id(dbutils.widgets.get("schema").strip(), "schema")
seed_violation = dbutils.widgets.get("seed_violation").strip().lower() == "true"

spark.sql(f"USE CATALOG `{catalog}`")
spark.sql(f"USE SCHEMA `{schema}`")


def load_manifest() -> list[dict]:
    path = os.path.join(os.getcwd(), "serving_manifest.json")
    if not os.path.exists(path):
        nb = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
        path = "/Workspace" + os.path.dirname(nb) + "/serving_manifest.json"
    with open(path) as f:
        return json.load(f)["tables"]


manifest = load_manifest()
for t in manifest:
    assert _COL.match(t["name"]) and all(_COL.match(c) for c in t["primary_key"]), t
    # One schema per demo: the manifest names the published
    # (synced) table; this gate checks its source MV, <name>_src, before the sync.
    t["src"] = f"{t['name']}_src"

# COMMAND ----------


@dataclass
class Check:
    name: str
    sql: str
    severity: str  # "error" | "warn"
    description: str = ""


CHECKS: List[Check] = []

# ── 1. Keys: non-null and unique, per manifest table ──────────────────────────

for t in manifest:
    keys = ", ".join(t["primary_key"])
    nulls = " OR ".join(f"{c} IS NULL" for c in t["primary_key"])
    CHECKS.append(Check(
        name=f"pk_not_null_{t['src']}",
        sql=f"SELECT COUNT(*) FROM {t['src']} WHERE {nulls}",
        severity="error",
        description=f"No null ({keys}) in {t['src']}",
    ))
    CHECKS.append(Check(
        name=f"pk_unique_{t['src']}",
        sql=f"SELECT COUNT(*) FROM (SELECT {keys} FROM {t['src']} GROUP BY {keys} HAVING COUNT(*) > 1)",
        severity="error",
        description=f"No duplicate ({keys}) in {t['src']}",
    ))

# ── 2. One build: every table carries serving_build's source_version ──────────

CHECKS.append(Check(
    name="one_source_version",
    sql="SELECT COUNT(*) FROM (" + " UNION ALL ".join(
        # An empty table (a sparse source on a small sample) has no version to check.
        f"SELECT '{t['src']}' AS t FROM {t['src']} "
        f"HAVING COUNT(*) > 0 AND (COUNT(DISTINCT source_version) != 1 "
        f"OR MAX(source_version) != (SELECT source_version FROM serving_build))"
        for t in manifest
    ) + ")",
    severity="error",
    description="Every serving table has exactly one source_version, equal to serving_build's",
))

# ── 3. Row counts reconcile to the curated sources (no fan-out, no drops) ─────


def reconcile(name: str, serving_sql: str, source_sql: str, description: str) -> None:
    CHECKS.append(Check(
        name=f"rowcount_{name}",
        sql=f"SELECT ABS(({serving_sql}) - ({source_sql}))",
        severity="error",
        description=description,
    ))


reconcile("serving_premise_profile_v1_src",
          "SELECT COUNT(*) FROM serving_premise_profile_v1_src",
          "SELECT COUNT(DISTINCT p.premise_id) FROM dim_premise p JOIN dim_service_point sp ON sp.premise_id = p.premise_id",
          "One profile row per premise that has a service point")
reconcile("serving_service_points_v1_src",
          "SELECT COUNT(*) FROM serving_service_points_v1_src",
          "SELECT COUNT(*) FROM dim_service_point sp JOIN dim_premise p ON p.premise_id = sp.premise_id",
          "One row per service point at a known premise")
reconcile("serving_meter_installations_v1_src",
          "SELECT COUNT(*) FROM serving_meter_installations_v1_src",
          "SELECT COUNT(*) FROM meter_installation",
          "One row per meter installation: none dropped by the service-point join (both drawers read it)")
reconcile("serving_bills_v1_src",
          "SELECT COUNT(*) FROM serving_bills_v1_src",
          "SELECT COUNT(*) FROM fact_customer_billing",
          "One row per billing line: payment and peer joins must not fan out, and the service-point join "
          "must not drop any (the customer drawer's bills read this table)")
reconcile("serving_service_events_v1_src",
          "SELECT COUNT(*) FROM serving_service_events_v1_src",
          "SELECT COUNT(*) FROM fact_service_event se JOIN dim_premise p ON p.premise_id = se.premise_id",
          "One row per service event at a known premise")
reconcile("serving_outage_impacts_v1_src",
          "SELECT COUNT(*) FROM serving_outage_impacts_v1_src",
          "SELECT COUNT(*) FROM fact_outage_customer_impact ci JOIN fact_outage_events o USING (outage_id) "
          "JOIN dim_premise p ON p.premise_id = ci.premise_id",
          "One row per outage impact at a known premise")
reconcile("serving_complaints_v1_src",
          "SELECT COUNT(*) FROM serving_complaints_v1_src",
          "SELECT COUNT(*) FROM fact_customer_complaints",
          "One row per complaint, attributed to a premise or not")
reconcile("serving_work_orders_v1_src",
          "SELECT COUNT(*) FROM serving_work_orders_v1_src",
          "SELECT COUNT(*) FROM fact_work_order wo JOIN dim_premise p ON p.premise_id = wo.premise_id",
          "One row per work order at a known premise")
reconcile("serving_der_devices_v1_src",
          "SELECT COUNT(*) FROM serving_der_devices_v1_src",
          "SELECT COUNT(*) FROM (SELECT DISTINCT d.premise_id, d.device_type, d.device_subtype, "
          "d.system_size_kwh_or_dc, d.install_date FROM fact_der_adoption d JOIN dim_premise p ON p.premise_id = d.premise_id)",
          "One row per distinct DER device at a premise")

reconcile("serving_account_profile_v1_src",
          "SELECT COUNT(*) FROM serving_account_profile_v1_src",
          "SELECT COUNT(*) FROM dim_account",
          "One row per account (account_current_premise must not fan out)")
reconcile("serving_customer_premises_v1_src",
          "SELECT COUNT(*) FROM serving_customer_premises_v1_src",
          "SELECT COUNT(*) FROM (SELECT DISTINCT b.customer_id, b.premise_id FROM bridge_account_premise b "
          "JOIN dim_customer c ON c.customer_id = b.customer_id JOIN dim_premise p ON p.premise_id = b.premise_id "
          "WHERE b.is_current)",
          "One row per customer and currently held premise")
reconcile("serving_customer_tenancies_v1_src",
          "SELECT COUNT(*) FROM serving_customer_tenancies_v1_src",
          "SELECT COUNT(*) FROM (SELECT DISTINCT h.customer_id, h.premise_id, h.account_id, h.valid_from, h.valid_to, h.is_current "
          "FROM hierarchy_version h JOIN dim_customer c ON c.customer_id = h.customer_id "
          "JOIN dim_premise p ON p.premise_id = h.premise_id)",
          "One row per distinct hierarchy tenancy")
reconcile("serving_account_premise_links_v1_src",
          "SELECT COUNT(*) FROM serving_account_premise_links_v1_src",
          "SELECT SUM(GREATEST(n, 1)) FROM (SELECT a.account_id, COUNT(l.account_premise_link_id) AS n FROM dim_account a "
          "JOIN dim_customer c ON c.customer_id = a.customer_id "
          "LEFT JOIN bridge_account_premise l ON l.account_id = a.account_id GROUP BY a.account_id)",
          "One row per account link, or one for an unlinked account")
reconcile("serving_customer_locations_v1_src",
          "SELECT COUNT(*) FROM serving_customer_locations_v1_src",
          "SELECT COUNT(*) FROM (SELECT DISTINCT a.customer_id, h.premise_id, sp.service_address, h.latitude, h.longitude "
          "FROM bridge_account_premise l JOIN dim_account a ON a.account_id = l.account_id "
          "JOIN dim_customer c ON c.customer_id = a.customer_id JOIN dim_premise_h3 h ON h.premise_id = l.premise_id "
          "LEFT JOIN dim_service_point sp ON sp.premise_id = l.premise_id)",
          "One row per distinct customer location")
reconcile("serving_active_outages_v1_src",
          "SELECT COUNT(*) FROM serving_active_outages_v1_src",
          "SELECT COUNT(*) FROM (SELECT DISTINCT customer_id, premise_id FROM hierarchy_version WHERE is_current) cur "
          "JOIN dim_customer c ON c.customer_id = cur.customer_id "
          "JOIN fact_active_outage_customer_impact i ON i.premise_id = cur.premise_id AND i.still_out "
          "JOIN fact_active_outage_event e ON e.active_outage_id = i.active_outage_id",
          "One row per customer and still-out impact at a current premise")
reconcile("serving_service_agreements_v1_src",
          "SELECT COUNT(*) FROM serving_service_agreements_v1_src",
          "SELECT COUNT(*) FROM dim_service_agreement sa JOIN dim_account a ON a.account_id = sa.account_id "
          "JOIN dim_customer c ON c.customer_id = a.customer_id",
          "One row per service agreement of a known account")
reconcile("serving_owner_profile_v1_src",
          "SELECT COUNT(*) FROM serving_owner_profile_v1_src",
          "SELECT COUNT(DISTINCT bpo.party_id) FROM bridge_premise_owner bpo "
          "JOIN dim_customer c ON c.customer_id = bpo.party_id WHERE bpo.is_current",
          "One row per party that currently owns a premise")
reconcile("serving_owner_portfolio_v1_src",
          "SELECT COUNT(*) FROM serving_owner_portfolio_v1_src",
          "SELECT COUNT(*) FROM bridge_premise_owner bpo JOIN dim_customer c ON c.customer_id = bpo.party_id "
          "JOIN dim_premise p ON p.premise_id = bpo.premise_id JOIN dim_premise_h3 h ON h.premise_id = bpo.premise_id "
          "WHERE bpo.is_current AND EXISTS (SELECT 1 FROM dim_service_point sp WHERE sp.premise_id = bpo.premise_id)",
          "One row per currently owned premise with a service point and a location (the current-tenant join "
          "must not fan out)")
reconcile("serving_search_index_v1_src",
          "SELECT COUNT(*) FROM serving_search_index_v1_src",
          "SELECT (SELECT COUNT(*) FROM bridge_account_premise b JOIN dim_account a ON a.account_id = b.account_id "
          "JOIN dim_customer c ON c.customer_id = b.customer_id JOIN dim_premise p ON p.premise_id = b.premise_id "
          "JOIN dim_premise_h3 h ON h.premise_id = b.premise_id WHERE b.is_current "
          "AND EXISTS (SELECT 1 FROM dim_service_point sp WHERE sp.premise_id = b.premise_id)) "
          "+ (SELECT COUNT(*) FROM dim_customer WHERE customer_type = 'commercial_parent' AND customer_name IS NOT NULL)",
          "One search row per currently linked account (with a service point and location) and per named "
          "commercial_parent org")
reconcile("serving_demo_config_v1_src",
          "SELECT COUNT(*) FROM serving_demo_config_v1_src",
          "SELECT COUNT(*) FROM curated_demo_config",
          "The demo config's one row")
reconcile("serving_program_reference_v1_src",
          "SELECT COUNT(*) FROM serving_program_reference_v1_src",
          "SELECT COUNT(*) FROM dim_program",
          "One row per program (the enrollment join must not fan out)")
reconcile("serving_map_premise_v1_src",
          "SELECT COUNT(*) FROM serving_map_premise_v1_src",
          "SELECT COUNT(*) FROM dim_premise_h3 h3 JOIN bridge_account_premise l "
          "ON l.premise_id = h3.premise_id AND l.is_current JOIN dim_customer c ON c.customer_id = l.customer_id",
          "One map row per occupied premise (the score / complaint / outage joins must not fan out)")
reconcile("serving_map_premise_theme_v1_src",
          "SELECT COUNT(*) FROM serving_map_premise_theme_v1_src",
          "SELECT COUNT(*) FROM (SELECT DISTINCT o.premise_id, fc.sub_category "
          "FROM (SELECT h3.premise_id, l.customer_id FROM dim_premise_h3 h3 JOIN bridge_account_premise l "
          "ON l.premise_id = h3.premise_id AND l.is_current JOIN dim_customer c ON c.customer_id = l.customer_id) o "
          "JOIN (SELECT fc.customer_id, fc.premise_id, fc.sub_category FROM fact_customer_complaints fc "
          "CROSS JOIN curated_demo_config cfg WHERE fc.sub_category IS NOT NULL "
          "AND fc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date) fc "
          "ON fc.customer_id = o.customer_id "
          "UNION SELECT o.premise_id, fc.sub_category "
          "FROM (SELECT h3.premise_id FROM dim_premise_h3 h3 JOIN bridge_account_premise l "
          "ON l.premise_id = h3.premise_id AND l.is_current JOIN dim_customer c ON c.customer_id = l.customer_id) o "
          "JOIN fact_customer_complaints fc ON fc.premise_id = o.premise_id CROSS JOIN curated_demo_config cfg "
          "WHERE fc.sub_category IS NOT NULL "
          "AND fc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date)",
          "One row per occupied premise and theme with an in-window complaint by its customer or pinned to it")
reconcile("serving_map_premise_program_v1_src",
          "SELECT COUNT(*) FROM serving_map_premise_program_v1_src WHERE customer_enrolled OR premise_enrolled",
          "SELECT COUNT(*) FROM (SELECT DISTINCT o.premise_id, fpe.program_id "
          "FROM (SELECT h3.premise_id, l.customer_id FROM dim_premise_h3 h3 JOIN bridge_account_premise l "
          "ON l.premise_id = h3.premise_id AND l.is_current JOIN dim_customer c ON c.customer_id = l.customer_id) o "
          "JOIN fact_program_enrollment fpe ON fpe.customer_id = o.customer_id "
          "WHERE fpe.enrollment_status IN ('active', 'completed') "
          "UNION SELECT o.premise_id, fpe.program_id "
          "FROM (SELECT h3.premise_id FROM dim_premise_h3 h3 JOIN bridge_account_premise l "
          "ON l.premise_id = h3.premise_id AND l.is_current JOIN dim_customer c ON c.customer_id = l.customer_id) o "
          "JOIN fact_program_enrollment fpe ON fpe.premise_id = o.premise_id "
          "WHERE fpe.enrollment_status IN ('active', 'completed'))",
          "One row per occupied premise and program it or its customer is enrolled in (DER-only rows are "
          "checked by map_program_rows_have_a_reason)")
reconcile("serving_map_active_outage_v1_src",
          "SELECT COUNT(*) FROM serving_map_active_outage_v1_src",
          "SELECT COUNT(*) FROM fact_active_outage_customer_impact i "
          "JOIN fact_active_outage_event e ON e.active_outage_id = i.active_outage_id "
          "JOIN dim_premise_h3 h3 ON h3.premise_id = i.premise_id "
          "JOIN bridge_account_premise l ON l.premise_id = i.premise_id AND l.is_current "
          "JOIN dim_customer lc ON lc.customer_id = l.customer_id "
          "JOIN dim_customer c ON c.customer_id = i.customer_id WHERE i.still_out",
          "One row per still-out impact at an occupied premise (exec_active_outage_points' rows)")


def shape(name: str, sql: str, description: str) -> None:
    CHECKS.append(Check(name=f"shape_{name}", sql=sql, severity="error", description=description))


# Derived tables (top-N, best-per-device, SCD2 deltas): their structure, not a count.
shape("serving_recommendations_v1_src",
      "SELECT COUNT(*) FROM (SELECT account_number FROM serving_recommendations_v1_src GROUP BY account_number "
      "HAVING COUNT(*) > 5 OR MIN(rank) != 1 OR MAX(rank) != COUNT(*))",
      "At most 5 recommendations per account, ranked 1..n")
shape("serving_der_opportunities_v1_src",
      "SELECT COUNT(*) FROM (SELECT account_number, device_type FROM serving_der_opportunities_v1_src "
      "GROUP BY ALL HAVING COUNT(*) > 1)",
      "At most one program opportunity per account and device type")
shape("serving_profile_changes_v1_src",
      "SELECT COUNT(*) FROM serving_profile_changes_v1_src WHERE customer_number IS NULL OR effective_from IS NULL "
      "OR (entity = 'account') != (account_number IS NOT NULL)",
      "Every change has a customer and a time; account changes, and only they, name an account")

# A new manifest table must come with its reconciliation (or, for a derived
# table, a shape check).
_unchecked = [t["src"] for t in manifest
              if not any(c.name in (f"rowcount_{t['src']}", f"shape_{t['src']}") for c in CHECKS)]
assert not _unchecked, f"add a reconcile() or shape() check for: {_unchecked}"

# ── 4. Current vs history ─────────────────────────────────────────────────────

CHECKS.append(Check(
    name="meter_one_current_per_service_point",
    sql="SELECT COUNT(*) FROM (SELECT service_point_number FROM serving_meter_installations_v1_src "
        "WHERE is_current GROUP BY 1 HAVING COUNT(*) > 1)",
    severity="error",
    description="At most one current meter per service point",
))
CHECKS.append(Check(
    name="service_point_current_meter_matches_history",
    sql="SELECT COUNT(*) FROM serving_service_points_v1_src sp "
        "LEFT JOIN serving_meter_installations_v1_src mi ON mi.service_point_number = sp.service_point_number AND mi.is_current "
        "WHERE sp.current_meter_number IS DISTINCT FROM mi.meter_number",
    severity="error",
    description="A service point's current meter is the current row of its meter history",
))
CHECKS.append(Check(
    name="premise_scoped_tables_have_premise",
    sql="SELECT " + " + ".join(
        f"(SELECT COUNT(*) FROM {t} WHERE premise_number IS NULL)"
        for t in ("serving_service_points_v1_src", "serving_bills_v1_src", "serving_service_events_v1_src",
                  "serving_outage_impacts_v1_src", "serving_work_orders_v1_src", "serving_der_devices_v1_src")
    ),
    severity="error",
    description="Rows the premise drawer reads by premise_number all have one (complaints may be unattributed)",
))

# ── 5. Map territory: the browser rebuilds exec_map_cells from these ──
# rows, so their unfiltered per-cell sums must equal the same sums taken the
# way exec_map_cells.sql takes them from the curated tables, at every H3
# resolution. Each check counts the cells (at any resolution) where any metric
# differs; a missing or extra cell counts too.

CHECKS.append(Check(
    name="map_customer_premise_count",
    sql="SELECT COUNT(*) FROM serving_map_premise_v1_src m JOIN (SELECT customer_id, COUNT(*) AS n "
        "FROM serving_map_premise_v1_src GROUP BY customer_id) x USING (customer_id) WHERE m.customer_premise_count != x.n",
    severity="error",
    description="customer_premise_count is the customer's number of territory premises",
))
CHECKS.append(Check(
    name="map_program_rows_have_a_reason",
    sql="SELECT COUNT(*) FROM serving_map_premise_program_v1_src "
        "WHERE NOT (customer_enrolled OR premise_enrolled OR has_der)",
    severity="error",
    description="Every map program row is an enrolment or a detected DER device",
))
CHECKS.append(Check(
    name="map_child_rows_have_a_premise",
    sql="SELECT " + " + ".join(
        f"(SELECT COUNT(*) FROM {t} x LEFT ANTI JOIN serving_map_premise_v1_src m ON m.premise_id = x.premise_id)"
        for t in ("serving_map_premise_theme_v1_src", "serving_map_premise_program_v1_src", "serving_map_active_outage_v1_src")
    ),
    severity="error",
    description="Theme, program and active-outage map rows all belong to a territory premise",
))

_CFG_WINDOW = "BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date"
_SERVING_CELLS = """
  SELECT r, h3, COUNT(*) AS n, COUNT(DISTINCT customer_id) AS n_cust,
         SUM(CASE WHEN payment_stressed_flag THEN 1 ELSE 0 END) AS n_ps, SUM(CASE WHEN critical_care_flag THEN 1 ELSE 0 END) AS n_cc,
         SUM(CASE WHEN liheap_eligible THEN 1 ELSE 0 END) AS n_lh, SUM(CASE WHEN high_user_flag THEN 1 ELSE 0 END) AS n_hu,
         SUM(CASE WHEN churn_risk_band = 'high' THEN 1 ELSE 0 END) AS n_churn,
         SUM(CASE WHEN engagement_tier = 'high' THEN 1 ELSE 0 END) AS n_eng,
         SUM(digital_adoption_score) AS s_dig, SUM(recent_outage_minutes_90d) AS s_out_c,
         SUM(outage_minutes_premise_90d) AS s_out_p, SUM(complaints_premise_90d) AS n_pinned,
         SUM(CASE WHEN risk_tier IN ('high', 'elevated') THEN 1 ELSE 0 END) AS n_risk,
         SUM(CASE WHEN is_currently_out THEN 1 ELSE 0 END) AS n_out
  FROM serving_map_premise_v1_src
  LATERAL VIEW explode(map(5, h3_res5, 6, h3_res6, 7, h3_res7, 8, h3_res8, 9, h3_res9)) AS r, h3
  GROUP BY r, h3"""
_SOURCE_CELLS = f"""
  WITH civ AS (
    SELECT h.premise_id, c.*, s.risk_tier,
           map(5, h.h3_res5, 6, h.h3_res6, 7, h.h3_res7, 8, h.h3_res8, 9, h.h3_res9) AS cells
    FROM dim_premise_h3 h
    JOIN bridge_account_premise l ON l.premise_id = h.premise_id AND l.is_current
    JOIN dim_customer c ON c.customer_id = l.customer_id
    LEFT JOIN ml_complaint_risk_scores s ON s.customer_id = c.customer_id
  ),
  po AS (
    SELECT oi.premise_id, SUM(oi.minutes_out) AS m FROM fact_outage_customer_impact oi CROSS JOIN curated_demo_config cfg
    WHERE oi.affected_start >= DATE_SUB(cfg.as_of_date, 90) AND oi.affected_start <= cfg.as_of_date GROUP BY 1
  ),
  pc AS (
    SELECT fc.premise_id, COUNT(*) AS n FROM fact_customer_complaints fc CROSS JOIN curated_demo_config cfg
    WHERE fc.premise_id IS NOT NULL AND fc.complaint_date {_CFG_WINDOW} GROUP BY 1
  ),
  ao AS (SELECT DISTINCT premise_id FROM fact_active_outage_customer_impact WHERE still_out)
  SELECT r, h3, COUNT(*) AS n, COUNT(DISTINCT civ.customer_id) AS n_cust,
         SUM(CASE WHEN payment_stressed_flag THEN 1 ELSE 0 END) AS n_ps,
         SUM(CASE WHEN critical_care_flag THEN 1 ELSE 0 END) AS n_cc,
         SUM(CASE WHEN liheap_eligible THEN 1 ELSE 0 END) AS n_lh,
         SUM(CASE WHEN high_user_flag THEN 1 ELSE 0 END) AS n_hu,
         SUM(CASE WHEN churn_risk_band = 'high' THEN 1 ELSE 0 END) AS n_churn,
         SUM(CASE WHEN engagement_tier = 'high' THEN 1 ELSE 0 END) AS n_eng,
         SUM(digital_adoption_score) AS s_dig, SUM(recent_outage_minutes_90d) AS s_out_c,
         SUM(COALESCE(po.m, 0)) AS s_out_p, SUM(COALESCE(pc.n, 0)) AS n_pinned,
         SUM(CASE WHEN risk_tier IN ('high', 'elevated') THEN 1 ELSE 0 END) AS n_risk,
         SUM(CASE WHEN ao.premise_id IS NOT NULL THEN 1 ELSE 0 END) AS n_out
  FROM civ
  LEFT JOIN po ON po.premise_id = civ.premise_id
  LEFT JOIN pc ON pc.premise_id = civ.premise_id
  LEFT JOIN ao ON ao.premise_id = civ.premise_id
  LATERAL VIEW explode(cells) AS r, h3
  GROUP BY r, h3"""
CHECKS.append(Check(
    name="map_cell_sums_match_sources",
    sql=f"SELECT (SELECT COUNT(*) FROM (({_SERVING_CELLS}) EXCEPT ALL ({_SOURCE_CELLS}))) "
        f"+ (SELECT COUNT(*) FROM (({_SOURCE_CELLS}) EXCEPT ALL ({_SERVING_CELLS})))",
    severity="error",
    description="Per-cell premise-grain sums of serving_map_premise_v1_src equal exec_map_cells' sums from the "
                "curated tables, at H3 res 5-9",
))

# Customer-grain complaint counts: each customer once per cell (exec_map_cells'
# cell_customer_complaints and cell_unmapped_complaints), counted from the fact
# vs. from the serving rows, overall and per theme.
# rep = one row per (cell, customer): their customer-level counts and one of
# their premises in the cell. A source complaint with no sub_category counts in
# the all-themes ('*') row only, as the theme table skips it.
_SERVING_CUST = """
  WITH rep AS (
      SELECT r, h3, customer_id, MIN(premise_id) AS premise_id,
           MAX(complaints_customer_90d) AS n_c, MAX(complaints_unmapped_90d) AS n_u
    FROM serving_map_premise_v1_src
    LATERAL VIEW explode(map(5, h3_res5, 6, h3_res6, 7, h3_res7, 8, h3_res8, 9, h3_res9)) AS r, h3
    GROUP BY r, h3, customer_id
  )
  SELECT r, h3, '*' AS theme, SUM(n_c) AS n_c, SUM(n_u) AS n_u FROM rep
  GROUP BY r, h3 HAVING SUM(n_c) > 0
  UNION ALL
  SELECT rep.r, rep.h3, t.sub_category, SUM(t.complaints_customer), SUM(t.complaints_unmapped)
  FROM rep JOIN serving_map_premise_theme_v1_src t ON t.premise_id = rep.premise_id
  GROUP BY rep.r, rep.h3, t.sub_category HAVING SUM(t.complaints_customer) > 0"""
_SOURCE_CUST = f"""
  WITH cu AS (
    SELECT DISTINCT r, h3, l.customer_id
    FROM dim_premise_h3 h
    JOIN bridge_account_premise l ON l.premise_id = h.premise_id AND l.is_current
    JOIN dim_customer c ON c.customer_id = l.customer_id
    LATERAL VIEW explode(map(5, h.h3_res5, 6, h.h3_res6, 7, h.h3_res7, 8, h.h3_res8, 9, h.h3_res9)) AS r, h3
  ),
  fc AS (
    SELECT fc.customer_id, fc.premise_id, fc.sub_category FROM fact_customer_complaints fc
    CROSS JOIN curated_demo_config cfg WHERE fc.complaint_date {_CFG_WINDOW}
  )
  SELECT r, h3, theme, COUNT(*) AS n_c, COUNT(CASE WHEN premise_id IS NULL THEN 1 END) AS n_u
  FROM cu JOIN fc ON fc.customer_id = cu.customer_id
  LATERAL VIEW explode(CASE WHEN fc.sub_category IS NULL THEN array('*') ELSE array('*', fc.sub_category) END) AS theme
  GROUP BY ALL"""
CHECKS.append(Check(
    name="map_cell_customer_complaints_match_sources",
    sql=f"SELECT (SELECT COUNT(*) FROM (({_SERVING_CUST}) EXCEPT ALL ({_SOURCE_CUST}))) "
        f"+ (SELECT COUNT(*) FROM (({_SOURCE_CUST}) EXCEPT ALL ({_SERVING_CUST})))",
    severity="error",
    description="Per-cell customer-grain complaint and unmapped counts (each customer once per cell, all "
                "themes and per theme) of the serving rows equal exec_map_cells' counts from the fact, at H3 res 5-9",
))

if seed_violation:
    CHECKS.insert(0, Check(
        name="HARNESS_SELF_TEST_intentional_violation",
        sql="SELECT 1 AS violations",
        severity="error",
        description="Intentional seeded violation — confirms the harness fails correctly",
    ))

# COMMAND ----------

results = []
for check in CHECKS:
    try:
        violations = int(spark.sql(check.sql).collect()[0][0])
    except Exception as exc:
        violations = -1
        print(f"ERROR executing check {check.name!r}: {exc}")
    results.append({"check": check.name, "severity": check.severity, "violations": violations,
                    "pass": violations == 0, "description": check.description})

header = f"{'CHECK':<60} {'SEV':<6} {'VIOLATIONS':>10}  {'STATUS'}"
print(header)
print("-" * len(header))
for r in results:
    status = "PASS" if r["pass"] else ("FAIL" if r["severity"] == "error" else "WARN")
    print(f"{r['check']:<60} {r['severity']:<6} {r['violations']:>10}  {status}")

# COMMAND ----------

failures = [r for r in results if not r["pass"] and r["severity"] == "error"]
if failures:
    lines = [f"  {f['check']}: {f['violations']} violation(s)" for f in failures]
    raise AssertionError(f"Serving contract failures ({len(failures)}):\n" + "\n".join(lines))
print(f"All {len(CHECKS)} checks passed.")
