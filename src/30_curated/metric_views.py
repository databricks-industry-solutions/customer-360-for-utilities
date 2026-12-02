# Databricks notebook source
# MAGIC %md
# MAGIC # Stage C — UC Metric Views
# MAGIC
# MAGIC Creates the governed metric views on top of the curated facts. These
# MAGIC are first-class Unity Catalog Metric Views (CREATE VIEW ... WITH
# MAGIC METRICS LANGUAGE YAML), distinct from SDP materialized views. Every
# MAGIC dimension and measure carries a `comment:` (propagates to the UC
# MAGIC column comment) and named-KPI measures carry `standard`/`kpi` column
# MAGIC tags (applied below, since CREATE OR REPLACE resets column metadata
# MAGIC on every run).

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "customer_360")
dbutils.widgets.text("as_of_date", "2018-12-31")
# "false" on a governed workspace whose UC tag policy rejects our tag values
#. When false, the metric views are still created with all
# column `comment:`s; only the `demo`/`standard`/`kpi` UC tags below are skipped.
dbutils.widgets.text("apply_data_asset_tags", "true")

import re

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")
_SAFE_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _check_id(value, label):
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


def _check_date(value, label):
    if not _SAFE_DATE.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check_id(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check_id(dbutils.widgets.get("schema").strip(), "schema")
as_of_date = _check_date(dbutils.widgets.get("as_of_date").strip(), "as_of_date")
APPLY_TAGS = dbutils.widgets.get("apply_data_asset_tags").strip().lower() == "true"

spark.sql(f"USE CATALOG `{catalog}`")
spark.sql(f"USE SCHEMA `{schema}`")

print(f"Creating metric views in {catalog}.{schema}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Helper views
# MAGIC
# MAGIC `v_reliability_base` bakes the served-customer denominator (territory
# MAGIC and county customer counts, off the current-tenancy bridge) onto
# MAGIC the outage-impact fact as constant columns, so SAIDI/SAIFI can be
# MAGIC computed as `SUM(...) / MAX(...)` inside a metric view — which cannot
# MAGIC otherwise reach a second fact at query time. It tracks the current
# MAGIC customer base with zero refresh choreography (plain view, not
# MAGIC materialized).

# COMMAND ----------

print("\nCreating helper views...")

spark.sql(f"""
CREATE OR REPLACE VIEW `{catalog}`.`{schema}`.`v_reliability_base`
COMMENT 'One row per customer interruption, with the served-customer counts (occupied premises in the territory and in its county) that metric_reliability divides by.'
AS
SELECT
  i.*,
  p.county,
  t.territory_customer_count,
  cc.county_customer_count
FROM `{catalog}`.`{schema}`.fact_outage_customer_impact i
LEFT JOIN `{catalog}`.`{schema}`.dim_premise p
  ON p.premise_id = i.premise_id
CROSS JOIN (
  SELECT COUNT(*) AS territory_customer_count
  FROM `{catalog}`.`{schema}`.bridge_account_premise
  WHERE is_current
) t
LEFT JOIN (
  SELECT p2.county, COUNT(*) AS county_customer_count
  FROM `{catalog}`.`{schema}`.bridge_account_premise b
  JOIN `{catalog}`.`{schema}`.dim_premise p2 ON p2.premise_id = b.premise_id
  WHERE b.is_current
  GROUP BY p2.county
) cc
  ON cc.county = p.county
""")
print("  ✓ v_reliability_base")

# COMMAND ----------

# All metric views use YAML v1.1 (DBR 17.2+ / serverless current channel).

METRIC_VIEWS: dict[str, str] = {
    # ────────────────────────────────────────────────────────────────
    # Feeds EE marketing segment targeting and the CSR view's usage chart.
    "metric_usage": f"""
version: 1.1
source: {catalog}.{schema}.fact_meter_readings_monthly
comment: "Monthly electricity use by customer segment, building type and county, with kWh per square foot and the EV, solar PV and heat-pump share."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
  - name: dim_premise
    source: {catalog}.{schema}.dim_premise
    on: source.premise_id = dim_premise.premise_id
dimensions:
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
  - name: Building Subtype
    expr: dim_premise.building_subtype
    comment: "Building type, e.g. Single-Family Detached, Multi-Family, SmallOffice."
  - name: Sqft Band
    expr: dim_premise.sqft_band
    comment: "Floor-area band of the premise; with building type, it defines the peer group."
  - name: Income Band
    expr: dim_customer.income_band
    comment: "Household income band, under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k."
  - name: Engagement Tier
    expr: dim_customer.engagement_tier
    comment: "Digital engagement tier: high | medium | low."
  - name: High User Flag
    expr: dim_customer.high_user_flag
    comment: "Average monthly kWh above the 75th percentile of the peer group (same building type and floor-area band)."
  - name: Payment Stressed Flag
    expr: dim_customer.payment_stressed_flag
    comment: "Any unpaid or partial bill in the trailing 12 months, or a previous balance over $200."
  - name: County
    expr: dim_premise.county
    comment: "County of the premise."
  - name: Year
    expr: source.year
    comment: "Calendar year of the meter reading."
  - name: Month
    expr: source.month
    comment: "Calendar month (1-12) of the meter reading."
measures:
  - name: Customer Count
    expr: COUNT(DISTINCT source.customer_id)
    comment: "Distinct customers with a meter reading in the slice."
  - name: Total kWh Delivered
    expr: SUM(source.kwh_delivered)
    comment: "kWh delivered from the grid (consumption)."
  - name: Total kWh Received
    expr: SUM(source.kwh_received)
    comment: "kWh exported back to the grid, e.g. from solar PV."
  - name: Avg Monthly kWh
    expr: AVG(source.kwh_delivered)
    comment: "Average kWh delivered per monthly reading."
  - name: Avg kWh per Sqft
    expr: SUM(source.kwh_delivered) / NULLIF(SUM(dim_premise.sqft), 0)
    comment: "Energy use intensity (EUI): kWh delivered per square foot of floor area, the ENERGY STAR benchmarking convention."
  - name: Total kWh EV
    expr: SUM(source.kwh_ev)
    comment: "kWh from EV charging."
  - name: Total kWh PV
    expr: SUM(source.kwh_pv)
    comment: "kWh produced or offset by on-site solar PV."
  - name: Total kWh HP
    expr: SUM(source.kwh_hp)
    comment: "kWh used by heat pumps."
""",
    # ────────────────────────────────────────────────────────────────
    "metric_complaints": f"""
version: 1.1
source: {catalog}.{schema}.fact_customer_complaints
comment: "Complaint volume, resolution and sentiment by month, category, channel and customer segment."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
dimensions:
  - name: Category
    expr: source.category
    comment: "outage | billing | billing_process | customer_service | service_quality | program."
  - name: Sub Category
    expr: source.sub_category
    comment: "Specific issue within the category, e.g. high_bill_dispute."
  - name: Channel
    expr: source.channel
    comment: "How the complaint came in: phone | online_chat | email | in_person | social_media | mail."
  - name: Severity
    expr: source.severity
    comment: "low | medium | high, as logged at intake."
  - name: Sentiment
    expr: source.sentiment_label
    comment: "Sentiment of the complaint text: very_negative | negative | mixed."
  - name: Resolution Status
    expr: source.resolution_status
    comment: "open | resolved | escalated, as of now."
  - name: Verbatim Language
    expr: source.verbatim_language
    comment: "Language of the complaint text (ISO code, e.g. en, es)."
  - name: Complaint Month
    expr: DATE_TRUNC('MONTH', source.complaint_date)
    comment: "Month the complaint was filed."
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
  - name: Engagement Tier
    expr: dim_customer.engagement_tier
    comment: "Digital engagement tier: high | medium | low."
  - name: Payment Stressed Flag
    expr: dim_customer.payment_stressed_flag
    comment: "Any unpaid or partial bill in the trailing 12 months, or a previous balance over $200."
  - name: High User Flag
    expr: dim_customer.high_user_flag
    comment: "Average monthly kWh above the 75th percentile of the peer group (same building type and floor-area band)."
  - name: Language Preference
    expr: dim_customer.language_preference
    comment: "Customer's preferred language on file, to compare with Verbatim Language."
measures:
  - name: Complaint Count
    expr: COUNT(1)
    comment: "Total complaints filed."
  - name: Distinct Customers Complaining
    expr: COUNT(DISTINCT source.customer_id)
    comment: "Distinct customers with at least one complaint in the slice."
  - name: Resolved Count
    expr: SUM(CASE WHEN source.resolution_status = 'resolved' THEN 1 ELSE 0 END)
    comment: "Complaints now resolved."
  - name: Escalated Count
    expr: SUM(CASE WHEN source.resolution_status = 'escalated' THEN 1 ELSE 0 END)
    comment: "Complaints now escalated."
  - name: Open Count
    expr: SUM(CASE WHEN source.resolution_status = 'open' THEN 1 ELSE 0 END)
    comment: "Complaints still open."
  - name: Avg Resolution Minutes
    expr: AVG(source.resolution_minutes)
    comment: "Average minutes from complaint intake to resolution."
  - name: Resolution Rate
    expr: SUM(CASE WHEN source.resolution_status = 'resolved' THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of complaints resolved."
  - name: Very Negative Share
    expr: SUM(CASE WHEN source.sentiment_label = 'very_negative' THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of complaints with very_negative sentiment."
""",
    # ────────────────────────────────────────────────────────────────
    # IEEE 1366-2022 reliability measures with a real served-customer
    # denominator (v_reliability_base). County comes baked onto
    # v_reliability_base, which needs it for the county denominator anyway.
    # SAIDI/SAIFI are contribution measures: unsliced they equal the system
    # values; sliced (cause, weather, month, circuit) each row is that slice's
    # contribution to the system total, the standard 'SAIDI by cause'
    # decomposition. County SAIDI alone re-slices its denominator. Not modelled:
    # ASAI (= 1 - SAIDI/525600 for an annual slice, a downstream calc) and
    # MAIFI (the generator has no sub-5-minute interruptions).
    "metric_reliability": f"""
version: 1.1
source: {catalog}.{schema}.v_reliability_base
comment: "IEEE 1366 reliability: SAIDI, SAIFI, CAIDI, CMI. Unsliced, SAIDI and SAIFI are system-wide; sliced, each row is that slice's share of the system total. County SAIDI is valid only by County."
joins:
  - name: outage
    source: {catalog}.{schema}.fact_outage_events
    on: source.outage_id = outage.outage_id
dimensions:
  - name: Circuit
    expr: source.circuit_id
    comment: "Distribution circuit the outage was on."
  - name: County
    expr: source.county
    comment: "County of the affected premise."
  - name: Cause Code
    expr: outage.cause_code
    comment: "Root cause: equipment_failure | vegetation | weather | animal | vehicle | planned_maintenance | unknown."
  - name: Weather Category
    expr: outage.weather_category
    comment: "Weather at the time: clear | wind_storm | ice_storm | severe_weather | heat_wave."
  - name: Is Major Event Day
    expr: outage.is_major_event_day
    comment: "IEEE 1366 Major Event Day (2.5-beta method); the excl MED measures leave these days out."
  - name: Duration Bucket
    expr: outage.duration_bucket
    comment: "Duration of the outage event: short_<=30m | medium_31_120m | long_2_6h | extended_6_24h | major_24h_plus."
  - name: Outage Month
    expr: DATE_TRUNC('MONTH', source.affected_start)
    comment: "Month the customer's interruption began."
  - name: Priority Restoration
    expr: source.priority_restoration_flag
    comment: "Customer restored first, e.g. critical care or medical baseline."
measures:
  - name: Customer Interruptions (CI)
    expr: COUNT(1)
    comment: "IEEE 1366 CI: sustained customer interruptions."
  - name: Customer Minutes Interrupted (CMI)
    expr: SUM(source.minutes_out)
    comment: "IEEE 1366 CMI: total customer-minutes of sustained interruption."
  - name: SAIDI
    expr: SUM(source.minutes_out) / MAX(source.territory_customer_count)
    comment: "Interruption minutes per served customer (IEEE 1366). Unsliced, the system SAIDI; sliced, that slice's contribution to it."
  - name: SAIDI (excl MED)
    expr: SUM(source.minutes_out) FILTER (WHERE NOT outage.is_major_event_day) / MAX(source.territory_customer_count)
    comment: "SAIDI without Major Event Days, the blue-sky reporting variant."
  - name: SAIFI
    expr: COUNT(1) / MAX(source.territory_customer_count)
    comment: "Interruptions per served customer (IEEE 1366). Unsliced, the system SAIFI; sliced, that slice's contribution to it."
  - name: SAIFI (excl MED)
    expr: COUNT(1) FILTER (WHERE NOT outage.is_major_event_day) / MAX(source.territory_customer_count)
    comment: "SAIFI without Major Event Days."
  - name: CAIDI (Avg Restoration Minutes)
    expr: AVG(source.minutes_out)
    comment: "Average restoration minutes per interruption (IEEE 1366 CAIDI = SAIDI / SAIFI)."
  - name: County SAIDI
    expr: SUM(source.minutes_out) / MAX(source.county_customer_count)
    comment: "SAIDI over each county's served customers. Valid only when grouped by County; any other grouping gives a meaningless number."
  - name: Distinct Outages
    expr: COUNT(DISTINCT source.outage_id)
    comment: "Distinct outage events in the slice."
  - name: Distinct Customers Affected
    expr: COUNT(DISTINCT source.customer_id)
    comment: "Distinct customers with at least one sustained interruption in the slice."
""",
    # ────────────────────────────────────────────────────────────────
    "metric_nps": f"""
version: 1.1
source: {catalog}.{schema}.fact_survey_responses
comment: "Net Promoter Score and promoter, passive and detractor counts by survey source, survey type, month and customer segment."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
dimensions:
  - name: Source System
    expr: source.source_system
    comment: "Survey platform: qualtrics | sqm."
  - name: Survey Type
    expr: source.survey_type
    comment: "nps_relationship | csat_transactional | sqm_call_evaluation."
  - name: NPS Bucket
    expr: source.nps_bucket
    comment: "Respondent bucket: promoter | passive | detractor."
  - name: Response Month
    expr: DATE_TRUNC('MONTH', source.response_date)
    comment: "Month the survey was completed."
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
  - name: Engagement Tier
    expr: dim_customer.engagement_tier
    comment: "Digital engagement tier: high | medium | low."
  - name: Payment Stressed Flag
    expr: dim_customer.payment_stressed_flag
    comment: "Any unpaid or partial bill in the trailing 12 months, or a previous balance over $200."
  - name: Churn Risk Band
    expr: dim_customer.churn_risk_band
    comment: "Churn risk from the legacy CRM score: high | medium | low."
measures:
  - name: Response Count
    expr: COUNT(1)
    comment: "Total survey responses."
  - name: Promoter Count
    expr: SUM(CASE WHEN source.nps_bucket = 'promoter' THEN 1 ELSE 0 END)
    comment: "Respondents scoring 9-10 (promoters)."
  - name: Detractor Count
    expr: SUM(CASE WHEN source.nps_bucket = 'detractor' THEN 1 ELSE 0 END)
    comment: "Respondents scoring 0-6 (detractors)."
  - name: Passive Count
    expr: SUM(CASE WHEN source.nps_bucket = 'passive' THEN 1 ELSE 0 END)
    comment: "Respondents scoring 7-8 (passives)."
  - name: NPS Score
    expr: 100.0 * (SUM(CASE WHEN source.nps_bucket = 'promoter' THEN 1 ELSE 0 END)
                  - SUM(CASE WHEN source.nps_bucket = 'detractor' THEN 1 ELSE 0 END))
          / NULLIF(COUNT(1), 0)
    comment: "100 x (promoters - detractors) / responses, the standard NPS formula (-100 to 100)."
  - name: Avg Score
    expr: AVG(source.score_0_10)
    comment: "Average likelihood-to-recommend score, 0-10."
""",
    # ────────────────────────────────────────────────────────────────
    # County and Account Tenure Band are included so csat_by_segment.sql
    # can read them from this view. County can't be a nested/snowflake
    # join (dim_account -> dim_premise): the metric-view join resolver
    # only lets a join's `on` reference `source`, not another join's
    # alias, whether declared nested or as two sibling joins — so it's a
    # MAX()-wrapped correlated scalar subquery instead
    # (dim_premise.premise_id is a PK, so MAX() over the single matching
    # row is exact, not an approximation).
    # csat_score_1_5 is set on every interaction, not only the ~10% surveyed in
    # fact_survey_responses, so this is the complete CSAT series and the
    # headline of the CSAT / Service & Experience view.
    "metric_csat": f"""
version: 1.1
source: {catalog}.{schema}.fact_csr_interactions
comment: "Contact-center CSAT (1-5) on every interaction, not only the surveyed sample, by queue, media, month and segment. Top-2-box = a score of 4 or 5."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
  - name: dim_account
    source: {catalog}.{schema}.dim_account
    on: source.account_id = dim_account.account_id
dimensions:
  - name: Media Type
    expr: source.media_type
    comment: "voice | chat | email | sms."
  - name: Queue
    expr: source.queue
    comment: "Contact-center queue the interaction was routed to."
  - name: Disposition Code
    expr: source.disposition_code
    comment: "Agent-logged outcome code for the interaction."
  - name: Interaction Month
    expr: DATE_TRUNC('MONTH', source.started_at)
    comment: "Month the interaction started."
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
  - name: Rate Category
    expr: dim_account.rate_category
    comment: "Rate category of the account: Residential | Commercial | Other."
  - name: County
    expr: (SELECT MAX(p.county) FROM {catalog}.{schema}.account_current_premise acp JOIN {catalog}.{schema}.dim_premise p ON p.premise_id = acp.premise_id WHERE acp.account_id = dim_account.account_id)
    comment: "County of the account's current premise."
  - name: Account Tenure Band
    expr: dim_account.account_tenure_band
    comment: "Account age as of {as_of_date}: new_<1yr | 1-3yr | 3-10yr | 10+yr."
measures:
  - name: Response Count
    expr: COUNT(1)
    comment: "Interactions with a CSAT score."
  - name: Avg CSAT 1-5
    expr: AVG(source.csat_score_1_5)
    comment: "Average CSAT score on a 1-5 scale."
  - name: Top2Box Count
    expr: SUM(CASE WHEN source.csat_score_1_5 >= 4 THEN 1 ELSE 0 END)
    comment: "Interactions scoring 4 or 5 of 5."
  - name: Top2Box Rate
    expr: SUM(CASE WHEN source.csat_score_1_5 >= 4 THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of interactions scoring 4 or 5 of 5 (top-2-box, the ACSI and J.D. Power convention). The headline CSAT measure."
""",
    # ────────────────────────────────────────────────────────────────
    "metric_fcr": f"""
version: 1.1
source: {catalog}.{schema}.fact_csr_interactions
comment: "First call resolution, handle time, wait time and abandon rate for contact-center interactions, by queue, agent, team, media and month."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
  - name: dim_agent
    source: {catalog}.{schema}.dim_agent
    on: source.agent_id = dim_agent.agent_id
dimensions:
  - name: Queue
    expr: source.queue
    comment: "Contact-center queue the interaction was routed to."
  - name: Media Type
    expr: source.media_type
    comment: "voice | chat | email | sms."
  - name: Disposition Code
    expr: source.disposition_code
    comment: "Agent-logged outcome code for the interaction."
  - name: Interaction Source
    expr: source.interaction_source
    comment: "Why the customer made contact: complaint | inquiry."
  - name: Interaction Month
    expr: DATE_TRUNC('MONTH', source.started_at)
    comment: "Month the interaction started."
  - name: Agent
    expr: source.agent_id
    comment: "Agent number of the handling agent."
  - name: Team
    expr: dim_agent.team_id
    comment: "Handling agent's team."
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
measures:
  - name: Interaction Count
    expr: COUNT(1)
    comment: "Total contact-center interactions."
  - name: FCR Count
    expr: SUM(CASE WHEN source.first_call_resolution_flag THEN 1 ELSE 0 END)
    comment: "Interactions resolved on first contact: no transfer and a resolved disposition."
  - name: FCR Rate
    expr: SUM(CASE WHEN source.first_call_resolution_flag THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of interactions resolved on first contact; utilities typically run 70-85%."
  - name: Avg Handle Time Seconds
    expr: AVG(source.handle_time_seconds)
    comment: "Average handle time (AHT) in seconds."
  - name: Avg Wait Time Seconds
    expr: AVG(source.wait_time_seconds)
    comment: "Average seconds a customer waited before an agent answered."
  - name: Abandon Rate
    expr: SUM(CASE WHEN source.abandoned_flag THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of interactions abandoned before being handled."
  - name: Avg CSAT
    expr: AVG(source.csat_score_1_5)
    comment: "Average CSAT score (1-5) on FCR-scoped interactions."
""",
    # ────────────────────────────────────────────────────────────────
    # Grain: fact_program_enrollment is one row per (customer, program,
    # premise); every program is a physical install or service, so the
    # per-record measures count installs. EM&V participation (enrolled /
    # eligible) is cross-view: Distinct Premises Enrolled over
    # metric_customer_base Service Locations Served (premise over premise), or
    # Distinct Customers Enrolled over its Distinct Customers. Feeds the EE
    # portfolio view and the CCO EE penetration tile.
    "metric_dsm_uptake": f"""
version: 1.1
source: {catalog}.{schema}.fact_program_enrollment
comment: "Program enrollments, completions, rebates and claimed kWh savings; one enrollment per customer, program and premise. For participation, divide by metric_customer_base."
joins:
  - name: dim_program
    source: {catalog}.{schema}.dim_program
    on: source.program_id = dim_program.program_id
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
dimensions:
  - name: Program ID
    expr: source.program_id
    comment: "Program code."
  - name: Program Name
    expr: dim_program.program_name
    comment: "Program name as shown to customers."
  - name: Program Type
    expr: dim_program.program_type
    comment: "EE_rebate (efficiency rebate) | EE_grant (low-income weatherization) | audit (energy assessment) | DR_enrollment (demand response) | DER_incentive (solar) | rate_program (time-of-use rate)."
  - name: Customer Segment
    expr: dim_program.customer_segment
    comment: "Who the program is for: residential | commercial."
  - name: Enrollment Status
    expr: source.enrollment_status
    comment: "active (ongoing) | completed."
  - name: Enrollment Month
    expr: DATE_TRUNC('MONTH', source.enrollment_date)
    comment: "Month the customer enrolled."
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
  - name: Engagement Tier
    expr: dim_customer.engagement_tier
    comment: "Digital engagement tier: high | medium | low."
  - name: Income Band
    expr: dim_customer.income_band
    comment: "Household income band, under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k."
measures:
  - name: Enrollment Count
    expr: COUNT(1)
    comment: "Enrollments: one per customer, program and premise, so a multi-site customer counts once per site."
  - name: Distinct Customers Enrolled
    expr: COUNT(DISTINCT source.customer_id)
    comment: "Distinct customers enrolled. Divided by metric_customer_base Distinct Customers, the customer participation rate."
  - name: Distinct Premises Enrolled
    expr: COUNT(DISTINCT source.premise_id)
    comment: "Distinct premises enrolled. Divided by metric_customer_base Service Locations Served, the premise participation rate."
  - name: Active Count
    expr: SUM(CASE WHEN source.enrollment_status = 'active' THEN 1 ELSE 0 END)
    comment: "Enrollments now active."
  - name: Completion Count
    expr: SUM(CASE WHEN source.enrollment_status = 'completed' THEN 1 ELSE 0 END)
    comment: "Enrollments completed."
  - name: Dropped Count
    expr: SUM(CASE WHEN source.enrollment_status = 'dropped' THEN 1 ELSE 0 END)
    comment: "Enrollments with status dropped. None in this dataset (statuses are active and completed), so always 0."
  - name: Completion Rate
    expr: SUM(CASE WHEN source.enrollment_status = 'completed' THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of enrollments completed (the EM&V completion rate)."
  - name: Total Rebates Paid
    expr: SUM(source.rebate_paid_usd)
    comment: "Rebates paid, USD."
  - name: Total kWh Saved Estimate
    expr: SUM(source.kwh_saved_estimate)
    comment: "Annual kWh savings as claimed by the program, not measured, so a realization rate cannot be computed."
""",
    # ────────────────────────────────────────────────────────────────
    # New. Replaces metric_tenure_at_premise — the actual asset is the full
    # temporal relationship web (bridge + customer + premise attrs), not
    # bare bridge math with no slicing dimensions.
    # Tenure = days link_start_date to link_end_date, open links to as_of_date.
    # Rate-switch history lives in dim_service_agreement (not modelled here).
    "metric_relationships": f"""
version: 1.1
source: {catalog}.{schema}.bridge_account_premise
comment: "Move-ins, move-outs, turnover and tenure of account occupancy at premises, by county, building type and customer class. Open tenancies are measured to {as_of_date}."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
  - name: dim_premise
    source: {catalog}.{schema}.dim_premise
    on: source.premise_id = dim_premise.premise_id
dimensions:
  - name: Tenancy Type
    expr: source.tenancy_type
    comment: "owner_occupied | tenant | commercial | vacant."
  - name: Link Status
    expr: source.link_status
    comment: "active | ended."
  - name: Is Current
    expr: source.is_current
    comment: "True for today's occupant; false for a past tenancy."
  - name: Move In Year
    expr: YEAR(source.link_start_date)
    comment: "Year the tenancy began."
  - name: Move Out Year
    expr: YEAR(source.link_end_date)
    comment: "Year the tenancy ended; NULL while it is open."
  - name: Termination Reason
    expr: source.link_termination_reason
    comment: "Why the tenancy ended, e.g. move_out | tenant_turnover; NULL while it is open."
  - name: County
    expr: dim_premise.county
    comment: "County of the premise."
  - name: Building Subtype
    expr: dim_premise.building_subtype
    comment: "Building type, e.g. Single-Family Detached, Multi-Family, SmallOffice."
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
measures:
  - name: Relationship Count
    expr: COUNT(1)
    comment: "Tenancies, current and past."
  - name: Distinct Customers
    expr: COUNT(DISTINCT source.customer_id)
    comment: "Distinct customers in the slice."
  - name: Distinct Premises
    expr: COUNT(DISTINCT source.premise_id)
    comment: "Distinct premises in the slice."
  - name: Distinct Accounts
    expr: COUNT(DISTINCT source.account_id)
    comment: "Distinct billing accounts in the slice."
  - name: Move Outs (Turnover)
    expr: SUM(CASE WHEN source.link_end_date IS NOT NULL THEN 1 ELSE 0 END)
    comment: "Tenancies that ended: move-outs and tenant turnover."
  - name: Turnover Rate
    expr: SUM(CASE WHEN source.link_end_date IS NOT NULL THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of tenancies that have ended."
  - name: Current Customer Count
    expr: SUM(CASE WHEN source.is_current THEN 1 ELSE 0 END)
    comment: "Tenancies of today's occupants."
  - name: Avg Tenure Days
    expr: AVG(DATEDIFF(COALESCE(source.link_end_date, DATE'{as_of_date}'), source.link_start_date))
    comment: "Average tenancy length in days; open tenancies run to {as_of_date}."
  - name: Median Tenure Days
    expr: MEDIAN(DATEDIFF(COALESCE(source.link_end_date, DATE'{as_of_date}'), source.link_start_date))
    comment: "Median tenancy length in days, less skewed by very long tenancies than the average."
""",
    # ────────────────────────────────────────────────────────────────
    # New. The keystone denominator view: every "% of customers" KPI in the
    # app (payment-stressed rate, EM&V participation rate, complaints per
    # 1k) needs this current-customer-base grain and nothing else exposes
    # it as a metric view.
    "metric_customer_base": f"""
version: 1.1
source: {catalog}.{schema}.bridge_account_premise
filter: source.is_current
comment: "The current customer base, one row per occupied premise (a multi-site customer counts once per site). The denominators for rates such as payment-stressed share and program participation."
joins:
  - name: dim_customer
    source: {catalog}.{schema}.dim_customer
    on: source.customer_id = dim_customer.customer_id
  - name: dim_premise
    source: {catalog}.{schema}.dim_premise
    on: source.premise_id = dim_premise.premise_id
dimensions:
  - name: Customer Class
    expr: dim_customer.customer_class
    comment: "Residential | Commercial."
  - name: County
    expr: dim_premise.county
    comment: "County of the premise."
  - name: Usage Band
    expr: dim_customer.usage_band
    comment: "Trailing 12-month use vs the peer group: low (below p25) | medium | high (above p75)."
  - name: Engagement Tier
    expr: dim_customer.engagement_tier
    comment: "Digital engagement tier: high | medium | low."
  - name: Income Band
    expr: dim_customer.income_band
    comment: "Household income band, under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k."
  - name: Churn Risk Band
    expr: dim_customer.churn_risk_band
    comment: "Churn risk from the legacy CRM score: high | medium | low."
  - name: Building Subtype
    expr: dim_premise.building_subtype
    comment: "Building type, e.g. Single-Family Detached, Multi-Family, SmallOffice."
  - name: Payment Stressed Flag
    expr: dim_customer.payment_stressed_flag
    comment: "Any unpaid or partial bill in the trailing 12 months, or a previous balance over $200."
  - name: Critical Care Flag
    expr: dim_customer.critical_care_flag
    comment: "Customer registered for critical care (priority restoration)."
  - name: LIHEAP Eligible
    expr: dim_customer.liheap_eligible
    comment: "Eligible for the Low Income Home Energy Assistance Program."
  - name: High User Flag
    expr: dim_customer.high_user_flag
    comment: "Average monthly kWh above the 75th percentile of the peer group (same building type and floor-area band)."
measures:
  - name: Service Locations Served
    expr: COUNT(1)
    comment: "Occupied premises today, the map's counting unit. The denominator for premise-grain rates."
  - name: Distinct Customers
    expr: COUNT(DISTINCT source.customer_id)
    comment: "Distinct current customers; a multi-site customer counts once, so this can be below Service Locations Served."
  - name: Payment Stressed Count
    expr: SUM(CASE WHEN dim_customer.payment_stressed_flag THEN 1 ELSE 0 END)
    comment: "Occupied premises with a payment-stressed customer."
  - name: Payment Stressed Rate
    expr: SUM(CASE WHEN dim_customer.payment_stressed_flag THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of occupied premises with a payment-stressed customer."
  - name: Churn High Count
    expr: SUM(CASE WHEN dim_customer.churn_risk_band = 'high' THEN 1 ELSE 0 END)
    comment: "Occupied premises with a high churn-risk customer."
  - name: Churn High Rate
    expr: SUM(CASE WHEN dim_customer.churn_risk_band = 'high' THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of occupied premises with a high churn-risk customer."
  - name: Critical Care Count
    expr: SUM(CASE WHEN dim_customer.critical_care_flag THEN 1 ELSE 0 END)
    comment: "Occupied premises with a critical-care customer."
  - name: LIHEAP Eligible Count
    expr: SUM(CASE WHEN dim_customer.liheap_eligible THEN 1 ELSE 0 END)
    comment: "Occupied premises with a LIHEAP-eligible customer."
  - name: High Engagement Rate
    expr: SUM(CASE WHEN dim_customer.engagement_tier = 'high' THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(1), 0)
    comment: "Share of occupied premises whose customer is in the high digital-engagement tier."
  - name: Avg Digital Adoption
    expr: AVG(dim_customer.digital_adoption_score)
    comment: "Average digital adoption score (0-100): autopay, paperless, mobile app, portal use and program participation."
  - name: Total Outage Minutes (90d)
    expr: SUM(dim_customer.recent_outage_minutes_90d)
    comment: "Trailing 90-day outage minutes of each premise's customer, summed over occupied premises."
  - name: Total Complaints (90d)
    expr: SUM(dim_customer.recent_complaint_count_90d)
    comment: "Trailing 90-day complaints of each premise's customer, summed over occupied premises."
""",
}

# COMMAND ----------

# Create each metric view.
results: dict[str, str] = {}
for view_name, yaml_body in METRIC_VIEWS.items():
    full_name = f"`{catalog}`.`{schema}`.`{view_name}`"
    try:
        spark.sql(
            f"CREATE OR REPLACE VIEW {full_name}\n"
            f"WITH METRICS\n"
            f"LANGUAGE YAML\n"
            f"AS $${yaml_body}$$"
        )
        results[view_name] = "ok"
        print(f"  ✓ {view_name}")
    except Exception as e:
        results[view_name] = str(e)
        print(f"  ✗ {view_name}: {e}")

ok = sum(1 for v in results.values() if v == "ok")
print(f"\nMetric views created: {ok} / {len(METRIC_VIEWS)}")

failures = {k: v for k, v in results.items() if v != "ok"}
if failures:
    raise RuntimeError(
        f"{len(failures)} metric view(s) failed to (re)create, leaving a stale "
        f"prior version live in UC: {failures}"
    )

# COMMAND ----------

# MAGIC %md
# MAGIC ## UC tags
# MAGIC
# MAGIC Object-level `demo` tag on every view/helper view. Column-level
# MAGIC `standard`/`kpi` tags on measures that map to a named industry KPI —
# MAGIC must be `ALTER TABLE ... ALTER COLUMN ... SET TAGS` (a metric view is
# MAGIC a VIEW object, but `ALTER VIEW` does not accept column clauses).
# MAGIC Column tags are reset by `CREATE OR REPLACE`, so this reapplies on
# MAGIC every pipeline run.

# COMMAND ----------

# Views to apply the demo tag to (metric views + helper views).
ALL_VIEWS = list(METRIC_VIEWS.keys()) + ["v_reliability_base"]

# View-level tags beyond `demo`, e.g. naming the governing standard.
VIEW_TAGS: dict[str, dict[str, str]] = {
    "metric_reliability": {"standard": "IEEE 1366-2022"},
}

# Column-level tags: view -> column -> {tag: value}. Only measures that map
# to a named, external industry KPI get tagged; every dimension/measure gets
# a `comment:` above regardless.
COLUMN_TAGS: dict[str, dict[str, dict[str, str]]] = {
    "metric_usage": {
        "Avg kWh per Sqft": {"standard": "ENERGY STAR EUI", "kpi": "EUI"},
    },
    "metric_reliability": {
        "Customer Interruptions (CI)": {"standard": "IEEE 1366-2022", "kpi": "CI"},
        "Customer Minutes Interrupted (CMI)": {"standard": "IEEE 1366-2022", "kpi": "CMI"},
        "SAIDI": {"standard": "IEEE 1366-2022", "kpi": "SAIDI"},
        "SAIDI (excl MED)": {"standard": "IEEE 1366-2022", "kpi": "SAIDI"},
        "SAIFI": {"standard": "IEEE 1366-2022", "kpi": "SAIFI"},
        "SAIFI (excl MED)": {"standard": "IEEE 1366-2022", "kpi": "SAIFI"},
        "CAIDI (Avg Restoration Minutes)": {"standard": "IEEE 1366-2022", "kpi": "CAIDI"},
        "County SAIDI": {"standard": "IEEE 1366-2022", "kpi": "SAIDI"},
    },
    "metric_nps": {
        "NPS Score": {"standard": "NPS (Bain)", "kpi": "NPS"},
    },
    "metric_csat": {
        "Top2Box Rate": {"standard": "ACSI / J.D. Power benchmark", "kpi": "CSAT-T2B"},
        "Avg CSAT 1-5": {"standard": "ACSI / J.D. Power benchmark", "kpi": "CSAT"},
    },
    "metric_fcr": {
        "FCR Rate": {"standard": "contact-center convention", "kpi": "FCR"},
        "Avg Handle Time Seconds": {"standard": "contact-center convention", "kpi": "AHT"},
        "Abandon Rate": {"standard": "contact-center convention", "kpi": "ABN"},
    },
    "metric_dsm_uptake": {
        "Completion Rate": {"standard": "EM&V (DOE/ACEEE)", "kpi": "COMPLETION"},
    },
}

if not APPLY_TAGS:
    print(
        "\napply_data_asset_tags=false — skipping metric-view object + column "
        "UC tags (governed workspace tag policy). All column comments already applied."
    )
else:
    print("\nApplying UC tags to metric views...")
    for view_name in ALL_VIEWS:
        full_name = f"`{catalog}`.`{schema}`.`{view_name}`"
        try:
            spark.sql(f"ALTER VIEW {full_name} UNSET TAGS ('managed_by', 'area', 'dir_name')")
            tags = {"demo": "customer-360-for-utilities", **VIEW_TAGS.get(view_name, {})}
            tag_clause = ", ".join(f"'{k}' = '{v}'" for k, v in tags.items())
            spark.sql(f"ALTER VIEW {full_name} SET TAGS ({tag_clause})")
            print(f"  ✓ {view_name} (object tags)")
        except Exception as e:
            print(f"  ✗ {view_name} (object tags): {e}")

    print("\nApplying UC column tags to named-KPI measures...")
    for view_name, columns in COLUMN_TAGS.items():
        full_name = f"`{catalog}`.`{schema}`.`{view_name}`"
        for column_name, tags in columns.items():
            tag_clause = ", ".join(f"'{k}' = '{v}'" for k, v in tags.items())
            try:
                spark.sql(
                    f"ALTER TABLE {full_name} ALTER COLUMN `{column_name}` SET TAGS ({tag_clause})"
                )
                print(f"  ✓ {view_name}.`{column_name}`")
            except Exception as e:
                print(f"  ✗ {view_name}.`{column_name}`: {e}")
