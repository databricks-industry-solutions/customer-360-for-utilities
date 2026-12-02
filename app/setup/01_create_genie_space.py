# Databricks notebook source
# MAGIC %md
# MAGIC # Create / Update Genie Space — Customer 360 "Ask the Map"
# MAGIC
# MAGIC Ships a Genie space over the curated schema so the Executive (CCO) map can
# MAGIC answer multi-turn natural-language questions and narrow the customers
# MAGIC shown on the map turn by turn, e.g.:
# MAGIC
# MAGIC > "Show me the customers who complain about high bills"
# MAGIC > → "Of those, which are in the top 25% for annual energy usage?"
# MAGIC
# MAGIC The app's `/api/genie/ask` route calls this space via the Genie
# MAGIC Conversation API and renders the returned `customer_id`s as map dots.
# MAGIC
# MAGIC Managed via REST API — Genie spaces are not yet first-class DAB
# MAGIC resources.
# MAGIC
# MAGIC ## serialized_space v2 — instruction channels
# MAGIC Business semantics live in structured channels Genie is designed to read
# MAGIC (`instructions.sql_snippets.filters`, `instructions.example_question_sqls`,
# MAGIC `benchmarks`), not bolted onto `description`. `description` stays a short
# MAGIC human-facing blurb; `instructions.text_instructions` holds only what
# MAGIC the UC table and column comments can't say (the map's customer_id/lat-lon
# MAGIC output contract, the FOCUS COHORT preamble, the frozen as-of date, and the
# MAGIC metric-view MEASURE() syntax). Table, column and code meanings live in
# MAGIC the comments; don't repeat them here.
# MAGIC
# MAGIC Field shapes below were confirmed empirically against a live workspace
# MAGIC (create a throwaway space, PATCH candidate shapes via `manage_genie`, export,
# MAGIC read back what stuck) — the public API docs describe the channels but not
# MAGIC every field name or the "every id-keyed list must be sorted by id" rule.
# MAGIC `join_specs` is deliberately NOT set here: an export of a space over this
# MAGIC schema shows Genie auto-populates join_specs itself (one entry per real UC
# MAGIC FK constraint, `sql: [condition, "--rt=RELATIONSHIP_TYPE--"]`) straight from
# MAGIC this schema's 79 real FK constraints (NOT ENFORCED RELY) — nothing to add by
# MAGIC hand. The one join pattern FKs can't express (point-in-time / half-open
# MAGIC windows) is taught via an example_question_sqls entry instead.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("curated_schema", "customer_360")
dbutils.widgets.text("app_schema", "customer_360")
dbutils.widgets.text("warehouse_id", "")
dbutils.widgets.text("workspace_folder", "")
# App name — used to look up the app's service principal and grant it CAN_RUN on
# the space (the app runs as a dedicated SP that does not inherit deployer grants).
dbutils.widgets.text("app_name", "")
# Auth mode (sp | obo) + the viewer principal to grant in obo mode. In sp mode
# the app SP gets CAN_RUN (app_name lookup below); in obo mode $viewer_grantee
# gets CAN_RUN, since "Ask the Map" runs as the viewer. Threaded from ${var.*}
# in resources/app.yml.
dbutils.widgets.text("auth_mode", "sp")
dbutils.widgets.text("viewer_grantee", "")
# This target's space id (var.genie_space_id). When set, that exact space is
# updated. When blank, only a space over THIS catalog.schema is adopted, never
# another target's space in the same workspace.
dbutils.widgets.text("space_id", "")

import hashlib
import json
import re

import requests

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def _check_id(value: str, label: str) -> str:
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check_id(dbutils.widgets.get("catalog").strip(), "catalog")
curated_schema = _check_id(dbutils.widgets.get("curated_schema").strip(), "curated_schema")
app_schema = _check_id(dbutils.widgets.get("app_schema").strip(), "app_schema")
warehouse_id = _check_id(dbutils.widgets.get("warehouse_id").strip(), "warehouse_id")

print(f"Catalog:        {catalog}")
print(f"Curated schema: {curated_schema}")
print(f"App schema:     {app_schema}")
print(f"Warehouse ID:   {warehouse_id}")


def q(table: str) -> str:
    """Fully-qualified table name in the curated schema, for use in SQL text."""
    return f"{catalog}.{curated_schema}.{table}"


# COMMAND ----------

# The data it reads is in the title, so targets that share a workspace each get
# their own, distinguishable space. LEGACY_DISPLAY_NAME is the title before
# that change; a legacy space is adopted only if its tables are this target's.
LEGACY_DISPLAY_NAME = "Customer 360 — Ask the Map"
DISPLAY_NAME = f"{LEGACY_DISPLAY_NAME} ({catalog}.{curated_schema})"

# description is a short human-facing blurb ONLY (space-list browsing,
# supervisor-agent routing) — everything Genie itself needs to read lives in
# the structured instruction channels below.
DESCRIPTION = (
    "Natural-language exploration of the utility customer base behind the "
    "Customer 360 executive map. Ask who is struggling, where they are, and "
    "narrow a population down step by step. Powers the map's conversational "
    "'ask the map' bar, which renders the customers in each answer as dots."
)

# Everything people ask about, up to Genie's 50-object limit per space. Left
# out: history/SCD versions, internal build steps, serving copies, ML features
# and training sets, daily meter readings (monthly + hourly profiles cover
# usage) and dim_agent. Adding one means dropping one.
CURATED = [
    # customers, premises, ownership
    "dim_customer", "dim_account", "dim_premise", "dim_premise_h3",
    "bridge_account_premise", "bridge_customer_account", "bridge_customer_hierarchy",
    "bridge_premise_owner", "dim_service_point", "dim_service_agreement",
    "dim_rate_schedule", "fact_service_event", "fact_assistance_enrollment",
    # usage, billing, DER, programs
    "fact_meter_readings_monthly", "fact_customer_hourly_load_profile",
    "peer_monthly_usage_benchmark", "fact_customer_billing", "fact_payment_history",
    "fact_der_adoption", "ml_pv_detection_predictions", "ml_ev_detection_predictions",
    "fact_program_enrollment", "dim_program",
    # customer experience
    "fact_customer_complaints", "ml_complaint_risk_scores", "fact_csr_interactions",
    "fact_survey_responses", "fact_survey_invitations", "fact_digital_engagement",
    "fact_social_mentions", "ref_cx_targets",
    # outages and field operations
    "fact_outage_events", "fact_outage_customer_impact", "fact_active_outage_event",
    "fact_active_outage_customer_impact", "fact_work_order", "dim_meter",
    "meter_installation",
    # the dataset's "today"
    "curated_demo_config",
    # metric views: preferred for aggregates (TEXT_INSTRUCTIONS)
    "metric_usage", "metric_complaints", "metric_reliability", "metric_nps",
    "metric_csat", "metric_fcr", "metric_dsm_uptake", "metric_relationships",
    "metric_customer_base",
]
TABLES = sorted(
    [f"{catalog}.{curated_schema}.{t}" for t in CURATED]
    # The per-session focus cohort carrier (FOCUS COHORT instructions).
    + [f"{catalog}.{app_schema}.app_focus_set"]
)
assert len(TABLES) == len(set(TABLES)) <= 50, f"{len(TABLES)} objects; Genie allows 50 per space"

SAMPLE_QUESTIONS = [
    "Show me the customers who complain about high bills",
    "Of those customers, which are in the top 25% for annual energy usage?",
    "Which customers are payment-stressed and have filed 2 or more complaints in the last 90 days?",
    "How many critical-care customers had more than 4 hours of outages in the last 90 days?",
    "List residential customers with high dissatisfaction risk, with their service address",
    "Which counties have the most LIHEAP-eligible customers not enrolled in any program?",
    "What are the top complaint sub-categories among high-usage customers?",
    "Show high-usage customers who are NOT enrolled in any demand-side program",
    "Who was the billing-responsible account at premise X in 2017?",
    "Which premises had a meter swap, and how many changed occupants over the period?",
]

# Only what the table and column comments can't say: the map's output
# contract, the app's focus preamble, the frozen "today", and the metric-view
# syntax. Meanings of tables, columns and codes live in the UC comments.
TEXT_INSTRUCTIONS = """\
## This powers a map
When the answer is a set of customers, include `customer_id`, `latitude` and
`longitude` (`dim_customer` → `bridge_account_premise` with `is_current` →
`dim_premise_h3`); the app draws them as dots. Return the full set unless a
limit is asked for. Aggregate questions return the aggregate, with no
`customer_id`.

## FOCUS COHORT preamble
A question may start with `[FOCUS COHORT — …]`: the rows of `app_focus_set`
for the `session_id` given there (use that literal). Join on `customer_id`,
and `premise_id` to `bridge_account_premise.premise_id` when it is set.
"these"/"them"/"the cohort" → restrict to it; "compare"/"vs territory"/
"overall" → return both, labeled.

## Dates
The data is frozen at `curated_demo_config.as_of_date`. "Today", "current" and
"last N days" are relative to it, never `CURRENT_DATE`. For complaints and
outages in the last 90 days, use the `*_90d` columns of `dim_customer`: the map
counts the same way.

## Metric views
Prefer the `metric_*` views for counts, rates and trends:
`SELECT <dims>, MEASURE(<measure>) AS x FROM metric_x GROUP BY ALL`, with
dimension and measure names backtick-quoted. Never `SELECT *` a metric view
or aggregate its columns outside `MEASURE()`. Use base tables for customer
lists (map dots).
"""

# COMMAND ----------

# sql_snippets.filters: the former "Key definitions" bullet list as boolean
# row-level predicates Genie can splice into a WHERE clause, with synonyms so
# it recognizes the vocabulary regardless of exact table context.
FILTERS = [
    {
        "display_name": "Complains about high bills",
        "sql": [
            "category = 'billing' AND sub_category IN ('high_bill_dispute','unexpected_charges')"
        ],
        "synonyms": ["complains about high bills", "billing complaint", "high bill dispute"],
    },
    {
        "display_name": "High usage / heavy user",
        "sql": ["high_user_flag = true"],
        "synonyms": ["high usage", "heavy user", "top quartile energy usage", "top 25% usage"],
    },
    {
        "display_name": "Payment stressed",
        "sql": ["payment_stressed_flag = true"],
        "synonyms": ["payment stressed", "payment stress", "struggling to pay"],
    },
    {
        "display_name": "Dissatisfied / high churn risk",
        "sql": ["churn_risk_band = 'high'"],
        "synonyms": ["dissatisfied", "high churn risk", "likely to escalate", "high dissatisfaction risk"],
    },
    {
        "display_name": "Critical care",
        "sql": ["critical_care_flag = true"],
        "synonyms": ["critical care", "medical priority"],
    },
    {
        "display_name": "LIHEAP eligible",
        "sql": ["liheap_eligible = true"],
        "synonyms": ["liheap eligible", "low-income assistance eligible"],
    },
    {
        "display_name": "Not enrolled in any program",
        "sql": [
            f"NOT EXISTS (SELECT 1 FROM {q('fact_program_enrollment')} fpe "
            "WHERE fpe.customer_id = dim_customer.customer_id "
            "AND fpe.enrollment_status IN ('active','completed'))"
        ],
        "synonyms": ["not enrolled", "not enrolled in any program", "no active program"],
    },
    {
        "display_name": "Demand response program",
        "sql": ["program_type = 'DR_enrollment'"],
        "synonyms": ["demand response", "demand response program", "DR program"],
    },
]

# instructions.example_question_sqls: certified queries teaching patterns
# structured channels can't (the map output shape, and the point-in-time
# half-open-window join that FK constraints alone can't express), plus one
# canonical metric-view MEASURE() example.
EXAMPLE_QUESTION_SQLS = [
    {
        "question": "Show me the customers who are payment-stressed, as dots on the map",
        "sql": (
            "SELECT DISTINCT c.customer_id, p.latitude, p.longitude\n"
            f"FROM {q('dim_customer')} c\n"
            f"JOIN {q('bridge_account_premise')} bap "
            "ON bap.customer_id = c.customer_id AND bap.is_current\n"
            f"JOIN {q('dim_premise_h3')} p ON p.premise_id = bap.premise_id\n"
            "WHERE c.payment_stressed_flag = true"
        ),
    },
    {
        "question": "Who was the billing-responsible account at premise X in 2017?",
        "sql": (
            "SELECT a.account_number\n"
            f"FROM {q('bridge_account_premise')} bap\n"
            f"JOIN {q('dim_premise')} pr ON pr.premise_id = bap.premise_id\n"
            f"JOIN {q('dim_account')} a ON a.account_id = bap.account_id\n"
            "WHERE pr.premise_number = 'X'\n"
            "  AND bap.billing_responsibility_flag = true\n"
            "  AND bap.link_start_date <= DATE '2017-06-01'\n"
            "  AND (bap.link_end_date IS NULL OR bap.link_end_date > DATE '2017-06-01')"
        ),
    },
    {
        "question": "What is our SAIDI by county?",
        "sql": (
            "SELECT `County`, MEASURE(`SAIDI`) AS saidi\n"
            f"FROM {q('metric_reliability')}\n"
            "GROUP BY ALL"
        ),
    },
]

# benchmarks: certified Q&A pairs for the Genie UI's benchmark runner, so
# future edits to this space can be regression-checked. Fixed literals only
# (no CURRENT_DATE) — the data is frozen at as_of_date.
BENCHMARKS = [
    {
        "question": "Show me the customers who complain about high bills",
        "sql": (
            "SELECT DISTINCT c.customer_id, p.latitude, p.longitude\n"
            f"FROM {q('dim_customer')} c\n"
            f"JOIN {q('fact_customer_complaints')} fc ON fc.customer_id = c.customer_id\n"
            f"JOIN {q('bridge_account_premise')} bap "
            "ON bap.customer_id = c.customer_id AND bap.is_current\n"
            f"JOIN {q('dim_premise_h3')} p ON p.premise_id = bap.premise_id\n"
            "WHERE fc.category = 'billing' AND fc.sub_category IN ('high_bill_dispute','unexpected_charges')"
        ),
    },
    {
        "question": "Which customers are payment-stressed and have filed 2 or more complaints in the last 90 days?",
        "sql": (
            "SELECT DISTINCT c.customer_id, p.latitude, p.longitude\n"
            f"FROM {q('dim_customer')} c\n"
            f"JOIN {q('bridge_account_premise')} bap "
            "ON bap.customer_id = c.customer_id AND bap.is_current\n"
            f"JOIN {q('dim_premise_h3')} p ON p.premise_id = bap.premise_id\n"
            "WHERE c.payment_stressed_flag = true AND c.recent_complaint_count_90d >= 2"
        ),
    },
    {
        "question": "How many critical-care customers had more than 4 hours of outages in the last 90 days?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('dim_customer')} c\n"
            "WHERE c.critical_care_flag = true AND c.recent_outage_minutes_90d > 240"
        ),
    },
    {
        "question": "Show high-usage customers who are NOT enrolled in any demand-side program",
        "sql": (
            "SELECT DISTINCT c.customer_id, p.latitude, p.longitude\n"
            f"FROM {q('dim_customer')} c\n"
            f"JOIN {q('bridge_account_premise')} bap "
            "ON bap.customer_id = c.customer_id AND bap.is_current\n"
            f"JOIN {q('dim_premise_h3')} p ON p.premise_id = bap.premise_id\n"
            "WHERE c.high_user_flag = true\n"
            "  AND NOT EXISTS (\n"
            f"    SELECT 1 FROM {q('fact_program_enrollment')} fpe\n"
            "    WHERE fpe.customer_id = c.customer_id AND fpe.enrollment_status IN ('active','completed')\n"
            "  )"
        ),
    },
    {
        "question": "What are the top complaint sub-categories among high-usage customers?",
        "sql": (
            "SELECT fc.sub_category, COUNT(*) AS n\n"
            f"FROM {q('fact_customer_complaints')} fc\n"
            f"JOIN {q('dim_customer')} c ON c.customer_id = fc.customer_id\n"
            "WHERE c.high_user_flag = true\n"
            "GROUP BY fc.sub_category\n"
            "ORDER BY n DESC"
        ),
    },
    # The rest lean on what column comments carry (allowed values, units,
    # flag meanings), so a comments rewrite that loses meaning shows up here.
    {
        "question": "How many premises are currently occupied by tenants?",
        "sql": (
            "SELECT COUNT(DISTINCT premise_id) AS n\n"
            f"FROM {q('bridge_account_premise')}\n"
            "WHERE is_current = true AND tenancy_type = 'tenant'"
        ),
    },
    {
        "question": "How many customers are enrolled in a demand response program?",
        "sql": (
            "SELECT COUNT(DISTINCT fpe.customer_id) AS n\n"
            f"FROM {q('fact_program_enrollment')} fpe\n"
            f"JOIN {q('dim_program')} p ON p.program_id = fpe.program_id\n"
            "WHERE p.program_type = 'DR_enrollment' AND fpe.enrollment_status IN ('active','completed')"
        ),
    },
    {
        "question": "How many outages lasted longer than 4 hours?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('fact_outage_events')}\n"
            "WHERE duration_minutes > 240"
        ),
    },
    {
        "question": "How many active accounts are enrolled in autopay?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('dim_account')}\n"
            "WHERE current_status = 'active' AND autopay_enrolled = true"
        ),
    },
    {
        "question": "How many premises use electric heating?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('dim_premise')}\n"
            "WHERE heating_fuel = 'electricity'"
        ),
    },
    {
        "question": "How many customers are payment-stressed and at high churn risk?",
        # An aggregate, so the governed metric view (TEXT_INSTRUCTIONS), not
        # COUNT(*) over dim_customer, which also counts prior customers.
        "sql": (
            "SELECT MEASURE(`Distinct Customers`) AS n\n"
            f"FROM {q('metric_customer_base')}\n"
            "WHERE `Payment Stressed Flag` = true AND `Churn Risk Band` = 'high'"
        ),
    },
    {
        "question": "Rank all outage causes by customer minutes interrupted, highest first.",
        "sql": (
            "SELECT `Cause Code`, MEASURE(`Customer Minutes Interrupted (CMI)`) AS cmi\n"
            f"FROM {q('metric_reliability')}\n"
            "GROUP BY ALL\n"
            "ORDER BY cmi DESC"
        ),
    },
    {
        "question": "What is the NPS score by customer class?",
        "sql": (
            "SELECT `Customer Class`, MEASURE(`NPS Score`) AS nps\n"
            f"FROM {q('metric_nps')}\n"
            "GROUP BY ALL"
        ),
    },
    # Over the tables added when the space widened to 49 objects.
    {
        "question": "How many premises have rooftop solar?",
        "sql": (
            "SELECT COUNT(DISTINCT premise_id) AS n\n"
            f"FROM {q('fact_der_adoption')}\n"
            "WHERE device_type = 'PV'"
        ),
    },
    {
        "question": "Show the customers with a high 30-day complaint risk",
        "sql": (
            "SELECT DISTINCT c.customer_id, p.latitude, p.longitude\n"
            f"FROM {q('ml_complaint_risk_scores')} r\n"
            f"JOIN {q('dim_customer')} c ON c.customer_id = r.customer_id\n"
            f"JOIN {q('bridge_account_premise')} bap ON bap.customer_id = c.customer_id AND bap.is_current\n"
            f"JOIN {q('dim_premise_h3')} p ON p.premise_id = bap.premise_id\n"
            "WHERE r.risk_tier = 'high'"
        ),
    },
    {
        "question": "How many customers likely have rooftop solar that isn't on record?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('ml_pv_detection_predictions')}\n"
            "WHERE pv_likely_flag = 1 AND has_pv_label = 0"
        ),
    },
    {
        "question": "How many premise inspection work orders are still open?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('fact_work_order')}\n"
            "WHERE work_type = 'premise_inspection' AND status = 'open'"
        ),
    },
    {
        "question": "Rank contact-center queues by number of interactions, highest first.",
        "sql": (
            "SELECT queue, COUNT(*) AS n\n"
            f"FROM {q('fact_csr_interactions')}\n"
            "GROUP BY queue\n"
            "ORDER BY n DESC"
        ),
    },
    {
        "question": "How many payment plans have defaulted?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('fact_assistance_enrollment')}\n"
            "WHERE program_type = 'payment_plan' AND status = 'defaulted'"
        ),
    },
    {
        "question": "How many premises are currently rented out under a landlord agreement?",
        "sql": (
            "SELECT COUNT(DISTINCT premise_id) AS n\n"
            f"FROM {q('bridge_premise_owner')}\n"
            "WHERE basis = 'landlord_agreement' AND is_current = true"
        ),
    },
    {
        "question": "How many meter swaps have there been?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('fact_service_event')}\n"
            "WHERE event_type = 'meter_swap'"
        ),
    },
    {
        "question": "How many customers are without power right now?",
        "sql": (
            "SELECT COUNT(DISTINCT customer_id) AS n\n"
            f"FROM {q('fact_active_outage_customer_impact')}\n"
            "WHERE still_out = true"
        ),
    },
    {
        "question": "How many social media mentions are negative or very negative?",
        "sql": (
            "SELECT COUNT(*) AS n\n"
            f"FROM {q('fact_social_mentions')}\n"
            "WHERE sentiment_label IN ('negative', 'very_negative')"
        ),
    },
    {
        "question": "How many parent organizations currently have subsidiaries?",
        "sql": (
            "SELECT COUNT(DISTINCT parent_customer_id) AS n\n"
            f"FROM {q('bridge_customer_hierarchy')}\n"
            "WHERE is_current = true"
        ),
    },
    {
        "question": "On weekdays, which hour of the day has the highest average load?",
        "sql": (
            "SELECT hour_of_day, AVG(avg_kwh) AS avg_kwh\n"
            f"FROM {q('fact_customer_hourly_load_profile')}\n"
            "WHERE day_type = 'weekday'\n"
            "GROUP BY hour_of_day\n"
            "ORDER BY avg_kwh DESC\n"
            "LIMIT 1"
        ),
    },
]

# COMMAND ----------


def _stable_hex_id(value: str) -> str:
    return hashlib.md5(value.encode("utf-8")).hexdigest()


def _sorted_by_id(items: list) -> list:
    # Every id-keyed list in serialized_space (sample_questions, filters,
    # measures, example_question_sqls, text_instructions, benchmarks.questions)
    # must be sorted by its hex id or the import is rejected — confirmed
    # empirically, not documented in the public API reference.
    return sorted(items, key=lambda item: item["id"])


# Prompt matching: Genie maps a question's words to stored values only on
# columns with entity matching on. An API-built space gets none, so Genie
# guessed codes (ILIKE '%payment plan%' for payment_plan). Turn it on for the
# coded string columns, the ones whose comment lists the codes ("a | b | c"),
# on tables only: a metric view's dimensions repeat those columns, and with
# them the space would pass Genie's limit of 120 such columns.
_coded = spark.sql(
    f"""SELECT c.table_name, c.column_name
        FROM {catalog}.information_schema.columns c
        JOIN {catalog}.information_schema.tables t USING (table_catalog, table_schema, table_name)
        WHERE c.table_schema = '{curated_schema}' AND c.data_type = 'STRING'
          AND c.comment LIKE '% | %' AND t.table_type <> 'METRIC_VIEW'"""
).collect()
CODED_COLUMNS: dict[str, list[str]] = {}
for _r in _coded:
    _tid = f"{catalog}.{curated_schema}.{_r.table_name}"
    if _tid in TABLES:
        CODED_COLUMNS.setdefault(_tid, []).append(_r.column_name)
_n_coded = sum(map(len, CODED_COLUMNS.values()))
# None means the comments aren't applied yet (curated_table_comments): the
# space would silently lose matching, so stop instead.
assert 0 < _n_coded <= 120, f"{_n_coded} entity-matching columns; need comments applied, and Genie allows 120"
print(f"Entity matching on {_n_coded} coded columns.")


def _table_entry(tid: str) -> dict:
    cols = sorted(CODED_COLUMNS.get(tid, []))
    if not cols:
        return {"identifier": tid}
    return {"identifier": tid, "column_configs": [
        {"column_name": c, "enable_format_assistance": True, "enable_entity_matching": True} for c in cols
    ]}


serialized_space = {
    "version": 2,
    "config": {
        "sample_questions": _sorted_by_id(
            [{"id": _stable_hex_id(q_), "question": [q_]} for q_ in SAMPLE_QUESTIONS]
        ),
    },
    "data_sources": {
        "tables": [_table_entry(tid) for tid in TABLES],
    },
    "instructions": {
        "text_instructions": [
            {"id": _stable_hex_id("text_instructions:v2"), "content": [TEXT_INSTRUCTIONS]},
        ],
        "example_question_sqls": _sorted_by_id(
            [
                {
                    "id": _stable_hex_id(f"eqs:{e['question']}"),
                    "question": [e["question"]],
                    "sql": [e["sql"]],
                }
                for e in EXAMPLE_QUESTION_SQLS
            ]
        ),
        "sql_snippets": {
            "filters": _sorted_by_id(
                [
                    {
                        "id": _stable_hex_id(f"filter:{f['display_name']}"),
                        "display_name": f["display_name"],
                        "sql": f["sql"],
                        "synonyms": f["synonyms"],
                    }
                    for f in FILTERS
                ]
            ),
        },
    },
    "benchmarks": {
        "questions": _sorted_by_id(
            [
                {
                    "id": _stable_hex_id(f"benchmark:{b['question']}"),
                    "question": [b["question"]],
                    "answer": [{"format": "SQL", "content": [b["sql"]]}],
                }
                for b in BENCHMARKS
            ]
        ),
    },
}

# COMMAND ----------

ctx = dbutils.notebook.entry_point.getDbutils().notebook().getContext()
host = ctx.apiUrl().get()
token = ctx.apiToken().get()
headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}

def _space_reads_this_schema(space_id: str) -> bool:
    """True when the space's tables are this target's (curated schema, plus
    app_focus_set from the app schema)."""
    r = requests.get(f"{host}/api/2.0/genie/spaces/{space_id}",
                     headers=headers, params={"include_serialized_space": "true"}, timeout=30)
    if not r.ok:
        return False
    tables = json.loads(r.json().get("serialized_space") or "{}").get("data_sources", {}).get("tables", [])
    ids = [t.get("identifier", "") for t in tables]
    ours = (f"{catalog}.{curated_schema}.", f"{catalog}.{app_schema}.")
    return (any(i.startswith(ours[0]) for i in ids)
            and all(i.startswith(ours) for i in ids))


existing_space_id = None
pinned_space_id = dbutils.widgets.get("space_id").strip()
if pinned_space_id:
    # The target names its space: update exactly that one, and refuse if it
    # reads another schema (a copy-pasted id from another target).
    _check_id(pinned_space_id, "space_id")
    if not _space_reads_this_schema(pinned_space_id):
        raise ValueError(
            f"space_id {pinned_space_id} doesn't exist or doesn't read {catalog}.{curated_schema}; "
            "fix var.genie_space_id for this target, or blank it to create a new space.")
    existing_space_id = pinned_space_id
else:
    # Same title is not enough: in a shared workspace a fixed title matched
    # another target's space and overwrote it. Adopt a space only
    # when its tables are this target's; otherwise create a new one.
    resp = requests.get(f"{host}/api/2.0/genie/spaces", headers=headers, timeout=30)
    resp.raise_for_status()
    for sp in resp.json().get("spaces", []):
        sid = sp.get("space_id") or sp.get("id")
        if sp.get("title") in (DISPLAY_NAME, LEGACY_DISPLAY_NAME) and _space_reads_this_schema(sid):
            existing_space_id = sid
            break

payload = {
    "title": DISPLAY_NAME,
    "description": DESCRIPTION,
    "warehouse_id": warehouse_id,
    "serialized_space": json.dumps(serialized_space),
}

if existing_space_id:
    resp = requests.patch(
        f"{host}/api/2.0/genie/spaces/{existing_space_id}",
        headers=headers,
        json=payload,
        timeout=60,
    )
    if not resp.ok:
        print(f"Update failed ({resp.status_code}): {resp.text[:500]}")
    resp.raise_for_status()
    space_id = existing_space_id
    action = "Updated"
else:
    payload["table_identifiers"] = TABLES
    resp = requests.post(
        f"{host}/api/2.0/genie/spaces",
        headers=headers,
        json=payload,
        timeout=60,
    )
    if not resp.ok:
        print(f"Create failed ({resp.status_code}): {resp.text[:500]}")
    resp.raise_for_status()
    result = resp.json()
    space_id = result.get("space_id") or result["id"]
    action = "Created"

    workspace_folder = dbutils.widgets.get("workspace_folder").strip()
    if workspace_folder:
        user_name = ctx.userName().get()
        source_path = f"/Users/{user_name}/{DISPLAY_NAME}"
        dest_path = f"{workspace_folder}/{DISPLAY_NAME}"
        requests.post(
            f"{host}/api/2.0/workspace/mkdirs",
            headers=headers,
            json={"path": workspace_folder},
            timeout=30,
        )
        requests.post(
            f"{host}/api/2.0/workspace/move",
            headers=headers,
            json={"source_path": source_path, "destination_path": dest_path},
            timeout=30,
        )

print(f"{action} Genie space: {space_id}")
print(f"URL: {host}/genie/rooms/{space_id}")
print(f"Tables: {len(TABLES)}")

# COMMAND ----------

# Assert the instructions round-tripped — the guard against a repeat of the
# old general_instructions silent-rejection problem this rewrite fixes. Fail
# loudly rather than falling back to stuffing content into description.
verify_resp = requests.get(
    f"{host}/api/2.0/genie/spaces/{space_id}",
    headers={**headers, "Content-Type": "application/json"},
    params={"include_serialized_space": "true"},
    timeout=30,
)
verify_resp.raise_for_status()
verify_body = verify_resp.json()
raw_serialized = verify_body.get("serialized_space")
if not raw_serialized:
    raise RuntimeError(
        "serialized_space missing from GET response after PATCH/POST — "
        "instructions did not round-trip. Aborting rather than silently "
        "leaving the space under-configured."
    )
round_tripped = json.loads(raw_serialized) if isinstance(raw_serialized, str) else raw_serialized
instr = round_tripped.get("instructions", {})
assert instr.get("text_instructions"), "text_instructions did not round-trip"
assert instr.get("example_question_sqls"), "example_question_sqls did not round-trip"
assert instr.get("sql_snippets", {}).get("filters"), "sql_snippets.filters did not round-trip"
assert round_tripped.get("benchmarks", {}).get("questions"), "benchmarks did not round-trip"
print("Verified: text_instructions, example_question_sqls, sql_snippets.filters, and benchmarks all round-tripped.")

# COMMAND ----------

# Grant CAN_RUN on the space to whoever runs "Ask the Map". Databricks Apps run
# as a dedicated SP that does NOT inherit the deploying user's grants, so without
# this the app's /api/genie/ask route hits 403 PERMISSION_DENIED on the space
# (same reason scripts/grant-permissions.sh grants on the UC schema). We PATCH
# (merge) so the owner/admin ACEs are preserved. Idempotent — safe to re-run.
#
# Mode selects the grantee (keep both paths):
#   sp  → the app's service principal (looked up from app_name).
#   obo → $viewer_grantee, the signed-in viewer principal. The permissions API
#         needs the ACE keyed by principal TYPE, so map '@' → user_name else
#         group_name (an SQL GRANT is type-agnostic, but this REST ACL is not —
#         a group passed as user_name, or vice versa, yields a wrong/failed ACE).
auth_mode = dbutils.widgets.get("auth_mode").strip().lower()
viewer_grantee = dbutils.widgets.get("viewer_grantee").strip()


def _grant_can_run(ace: dict) -> None:
    perm_resp = requests.patch(
        f"{host}/api/2.0/permissions/genie/{space_id}",
        headers=headers,
        json={"access_control_list": [{**ace, "permission_level": "CAN_RUN"}]},
        timeout=30,
    )
    if perm_resp.ok:
        print(f"Granted CAN_RUN on space to {ace}")
    else:
        print(f"Warning: could not grant CAN_RUN {ace} "
              f"({perm_resp.status_code}): {perm_resp.text[:300]}")


if auth_mode == "obo":
    if viewer_grantee:
        # '@' heuristic: an email is a user, anything else (e.g. 'account users')
        # is a group.
        ace = ({"user_name": viewer_grantee} if "@" in viewer_grantee
               else {"group_name": viewer_grantee})
        try:
            _grant_can_run(ace)
        except Exception as e:
            print(f"Warning: could not grant viewer CAN_RUN on space: {e}")
    else:
        print("auth_mode=obo but no viewer_grantee provided; skipping space grant "
              "(viewers will 403 on 'Ask the Map' until granted CAN_RUN).")
else:
    app_name = dbutils.widgets.get("app_name").strip()
    if app_name:
        _check_id(app_name, "app_name")
        try:
            app_resp = requests.get(f"{host}/api/2.0/apps/{app_name}", headers=headers, timeout=30)
            app_resp.raise_for_status()
            sp_client_id = app_resp.json().get("service_principal_client_id")
            if sp_client_id:
                _grant_can_run({"service_principal_name": sp_client_id})
            else:
                print(f"Warning: app {app_name!r} has no service_principal_client_id yet; "
                      "skipping space grant (run this job again after the app is created).")
        except Exception as e:
            print(f"Warning: could not grant app SP on space: {e}")
    else:
        print("No app_name provided; skipping app-SP space grant "
              "(the app will 403 on 'Ask the Map' until the SP is granted CAN_RUN).")

print()
print("➜ Set DATABRICKS_GENIE_SPACE_ID in the app config to this space_id.")

# COMMAND ----------

# Returned as the run output so callers can read the id without parsing logs.
dbutils.notebook.exit(space_id)
