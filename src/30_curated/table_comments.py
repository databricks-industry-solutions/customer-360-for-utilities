# Databricks notebook source
# MAGIC %md
# MAGIC # Column Comments & UC Tags — customer_360
# MAGIC
# MAGIC Applies the **UC tag** (`demo = customer-360-for-utilities`) to every curated
# MAGIC table, and **column-level COMMENTs** from the `COLUMN_COMMENTS` dict below.
# MAGIC
# MAGIC TABLE-level comments are owned by the SDP DDL (`src/*.sql`) — this notebook
# MAGIC deliberately does **not** issue `COMMENT ON TABLE`.

# COMMAND ----------

dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "customer_360")
# "false" on a governed workspace whose UC tag policy rejects our tag values
#. When false, this notebook still
# applies COLUMN COMMENTs but skips the `demo` UC tag. Kept in sync with the
# databricks.yml data_asset_tags var (asserted in check-release-config.py).
dbutils.widgets.text("apply_data_asset_tags", "true")

import re
from concurrent.futures import ThreadPoolExecutor, as_completed

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def _check_id(value, label):
    if not _SAFE_ID.match(value):
        raise ValueError(f"Invalid {label}: {value!r}")
    return value


catalog = _check_id(dbutils.widgets.get("catalog").strip(), "catalog")
schema = _check_id(dbutils.widgets.get("schema").strip(), "schema")
APPLY_TAGS = dbutils.widgets.get("apply_data_asset_tags").strip().lower() == "true"

spark.sql(f"USE CATALOG `{catalog}`")
spark.sql(f"USE SCHEMA `{schema}`")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Helpers

# COMMAND ----------


def apply_uc_tags(table_name):
    """Every table carries the demo tag."""
    try:
        spark.sql(
            f"ALTER TABLE `{table_name}` SET TAGS ("
            f"'demo' = 'customer-360-for-utilities')"
        )
        return "ok"
    except Exception as e:
        return str(e)


def apply_column_comments(table_name, column_comments):
    """Apply COMMENT ON COLUMN for each column that actually exists. Skips
    missing columns gracefully. Never issues COMMENT ON TABLE."""
    results = {}
    # Only the comments that differ: each COMMENT ON COLUMN is a metadata commit.
    existing = {c.name: (c.metadata or {}).get("comment") or "" for c in spark.table(table_name).schema.fields}
    for col_name, col_comment in column_comments.items():
        if col_name not in existing:
            results[col_name] = "skipped (column not found)"
            continue
        if existing[col_name] == col_comment:
            results[col_name] = "unchanged"
            continue
        try:
            escaped = col_comment.replace("'", "''")
            spark.sql(
                f"COMMENT ON COLUMN `{table_name}`.`{col_name}` IS '{escaped}'"
            )
            results[col_name] = "ok"
        except Exception as e:
            results[col_name] = str(e)
    return results


# COMMAND ----------

# MAGIC %md
# MAGIC ## Discover tables & apply UC tags
# MAGIC
# MAGIC Tags go on EVERY base table. We exclude SDP internals
# MAGIC (`__materialization*`, `event_log*`) and metric views (`METRIC_VIEW`,
# MAGIC tagged by `metric_views.py`).

# COMMAND ----------

discovered = spark.sql(
    f"""
    SELECT table_name, table_type
    FROM `{catalog}`.information_schema.tables
    WHERE table_schema = '{schema}'
    """
).collect()

taggable_tables = [
    row["table_name"]
    for row in discovered
    if not row["table_name"].startswith("__materialization")
    and not row["table_name"].startswith("event_log")
    and (row["table_type"] or "").upper() != "METRIC_VIEW"
]

print(f"Discovered {len(discovered)} objects; tagging {len(taggable_tables)} tables.")

if not APPLY_TAGS:
    print(
        "apply_data_asset_tags=false — skipping UC tags "
        "(governed workspace tag policy). Column comments still applied below."
    )
else:
    tag_ok = 0
    tag_fail = 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {pool.submit(apply_uc_tags, t): t for t in taggable_tables}
        for future in as_completed(futures):
            table_name = futures[future]
            result = future.result()
            if result == "ok":
                tag_ok += 1
            else:
                tag_fail += 1
                print(f"  TAG FAILED: {table_name}: {result}")
    print(f"\nTags: {tag_ok} applied, {tag_fail} failed")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Column comments

# COMMAND ----------

_INGESTED_AT = "Pipeline load timestamp (curation run time)."

# An empty string clears a column's earlier UC comment: used for keys and ids
# whose name says all there is to say.
COLUMN_COMMENTS = {
    # ── Dimensions ──────────────────────────────────────────────────
    "dim_customer": {
        "customer_id": "",
        "customer_number": "Customer number as shown to staff.",
        "customer_type": "residential | commercial_standalone | commercial_chain | commercial_subsidiary | commercial_parent | landlord_portfolio.",
        "customer_name": "Fictional organization name for commercial_parent customers; NULL for everyone else.",
        "n_premises_owned": "Premises this customer holds directly, across their accounts.",
        "n_premises_portfolio": "Premises across the whole organization, including subsidiaries. Same as n_premises_owned for everyone else.",
        "is_prior_customer": "A former customer: has a profile but no activity in the display window.",
        "customer_class": "Residential | Commercial.",
        "income_band": "Household income band from census data (under_25k .. over_200k).",
        "household_size": "Household size 1-6 (residential only; NULL for commercial).",
        "age_band_hoh": "Age band of the head of household (18_34 .. 65_plus).",
        "language_preference": "Preferred language (EN | ES | OTHER).",
        "tenure": "Housing tenure (own | rent).",
        "critical_care_flag": "Depends on medical equipment at home (critical care); gets priority restoration in an outage.",
        "liheap_eligible": "Eligible for LIHEAP energy assistance by income and household size.",
        "customer_since_date": "Date the customer relationship started.",
        "payment_stressed_flag": "Any unpaid or partially paid bill in the last 12 months, or a previous balance over $200.",
        "payment_late_flag": "Any bill paid late in the last 12 months.",
        "high_user_flag": "Average monthly kWh above the 75th percentile of similar premises (same building type and size band).",
        "usage_band": "low | medium | high: usage vs similar premises (below p25 / between / above p75).",
        "engagement_tier": "high | medium | low digital engagement: autopay, paperless and portal use.",
        "digital_adoption_score": "Digital engagement score, 0–100: autopay, paperless, mobile app, portal use, and program participation.",
        "churn_risk_band": "low | medium | high, from the latest legacy CRM churn-risk score.",
        "recent_outage_minutes_90d": "Total minutes without power in the 90 days before the demo's as-of date.",
        "recent_outage_events_90d": "Distinct outages in the 90 days before the demo's as-of date.",
        "recent_complaint_count_90d": "Complaints filed in the 90 days before the demo's as-of date.",
        "avg_monthly_kwh_12mo": "Average monthly kWh over the last 12 months.",
        "peer_p75_avg_monthly_kwh": "75th-percentile average monthly kWh of similar premises: the high_user_flag threshold.",
        "peer_building_subtype": "Building type of the peer group used for usage benchmarks.",
        "peer_sqft_band": "Size band of the peer group used for usage benchmarks.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_account": {
        "account_id": "",
        "account_number": "Account number as shown to staff; the app searches and links by it.",
        "customer_id": "",
        "customer_number": "",
        "parent_account_id": "For a chain site account, the chain's consolidated-billing account; NULL otherwise.",
        "account_group": "standard | consolidated_billing (a chain site, billed together) | corporate_parent (the chain's consolidated bill; no premise).",
        "customer_class": "Residential | Commercial.",
        "rate_schedule": "Rate code in effect (res_d1, res_d8_ev, com_d6, ...).",
        "rate_category": "Residential | Commercial | Other.",
        "rate_display_name": "Human-readable rate name (Standard / EV Time-of-Use / Industrial / ...).",
        "autopay_enrolled": "True if bills are paid automatically (autopay).",
        "paperless_enrolled": "True if bills are delivered electronically instead of on paper.",
        "marketing_consent": "Opted in to marketing communications.",
        "preferred_channel": "Preferred contact channel (email | sms | mail).",
        "account_opened_date": "Date the account was opened.",
        "current_status": "active | suspended | closed, today. Changes over time are in dim_account_history.",
        "account_tenure_years": "Whole years on the account as of the demo's as-of date.",
        "account_tenure_band": "new_<1yr | 1-3yr | 3-10yr | 10+yr.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_premise": {
        "premise_id": "",
        "premise_number": "Premise number: the building's FEMA id as a lowercase UUID.",
        "source_building_id": "Raw FEMA building id (braced), kept for lineage.",
        "occupancy_class": "Residential | Commercial.",
        "primary_occupancy": "FEMA primary occupancy, e.g. Single Family Dwelling, Retail Trade.",
        "building_subtype": "ResStock-aligned building type (Single-Family Detached / Multi-Family / Mobile Home / Small/Medium/LargeOffice).",
        "sqft": "Building footprint area in square feet.",
        "year_built": "Year of construction (synthesized).",
        "heating_fuel": "natural_gas | electricity | propane | fuel_oil.",
        "envelope_quality": "Building-envelope quality (low | medium | high).",
        "hvac_system_type": "HVAC system (central_ac | window_units | no_cooling | rooftop_unit).",
        "city": "City of the property.",
        "zip_code": "Property ZIP code.",
        "county": "County name.",
        "county_fips": "Five-digit state+county FIPS code.",
        "census_tract": "Census tract identifier.",
        "latitude": "Centroid latitude (WGS84).",
        "longitude": "Centroid longitude (WGS84).",
        "centroid_point": "Building centroid as a point geometry (WGS84).",
        "footprint_polygon": "Building footprint as a polygon geometry (WGS84).",
        "climate_zone": "Climate zone (constant '5A' for the demo territory).",
        "sqft_band": "Banded square footage for peer-group benchmarks (<1000 .. 15000+).",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_premise_h3": {
        "premise_id": "",
        "premise_number": "",
        "latitude": "Centroid latitude (WGS84).",
        "longitude": "Centroid longitude (WGS84).",
        "h3_res5": "H3 map cell at resolution 5 (about county scale), as an integer index.",
        "h3_res6": "H3 map cell at resolution 6 (a cluster of neighborhoods), as an integer index.",
        "h3_res7": "H3 map cell at resolution 7 (a neighborhood), as an integer index.",
        "h3_res8": "H3 map cell at resolution 8 (part of a neighborhood), as an integer index.",
        "h3_res9": "H3 map cell at resolution 9 (about a block), as an integer index.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_service_point": {
        "service_point_id": "",
        "service_point_number": "",
        "premise_id": "",
        "service_location_number": "Service location number from the source premise service record.",
        "commodity": "Always 'electric'.",
        "service_point_type": "residential_single_meter | commercial_small | commercial_large | other.",
        "phase_code": "Electrical phase (single_phase | three_phase).",
        "nominal_service_voltage": "Nominal service voltage in volts.",
        "amperage_service_size": "Service size in amps.",
        "is_smart_meter": "True if served by a smart (AMI) meter.",
        "service_address": "Synthesized service street address.",
        "service_city": "City of the service address.",
        "service_state": "State of the service address (e.g. 'MI').",
        "service_zip": "Service ZIP code.",
        "in_service_date": "Date electric service was first energized.",
        "service_status": "active | disconnected.",
        "is_primary_service_point": "True for one service point per premise; filter on it for one row per premise.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_meter": {
        "meter_id": "",
        "meter_number": "",
        "commodity": "Always 'electric'.",
        "meter_seq": "Sequence number of this meter at the service point (1 = original).",
        "is_replacement": "True if this is a swap-in replacement meter.",
        "serial_number": "Synthesized meter serial number.",
        "manufacturer": "Meter manufacturer (Itron | Landis+Gyr | Honeywell | Sensus | GE).",
        "model_number": "Meter model number.",
        "install_date": "Date the meter was installed.",
        "communication_protocol": "AMI/AMR communication protocol (rf_mesh_* | cellular | none_amr_walk_by).",
        "firmware_version": "Meter firmware version (NULL for AMR meters).",
        "status": "active | replaced (the original meter of a swap).",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_service_agreement": {
        "service_agreement_id": "",
        "service_agreement_number": "",
        "account_id": "",
        "account_number": "",
        "customer_id": "",
        "premise_id": "",
        "service_point_id": "",
        "rate_schedule": "Rate code for this agreement.",
        "effective_date": "Start of the agreement.",
        "termination_date": "End of the agreement; NULL while it is in effect.",
        "status": "active | suspended | terminated.",
        "is_current": "True for the agreement in effect today.",
        "agreement_seq": "Agreement number within the account: a rate switch ends agreement 1 and starts agreement 2.",
        "termination_reason": "rate_change | account_closed | account_reassignment; NULL while in effect.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_rate_schedule": {
        "rate_schedule_id": "Rate code, e.g. res_d1, res_d8_ev, com_d4.",
        "rate_display_name": "Human-readable rate name.",
        "rate_category": "Residential | Commercial.",
        "is_time_of_use": "True if the rate has TOU peak/off-peak pricing.",
        "is_medical_baseline": "True if reserved for medical-baseline (critical-care) customers.",
        "service_charge_usd": "Fixed monthly customer charge in USD.",
        "energy_charge_per_kwh": "Volumetric energy rate in USD per kWh (peak rate for TOU rates).",
        "demand_charge_per_kw": "Commercial demand charge in USD per kW (0 for residential).",
        "description": "Plain-language description of the rate.",
    },
    "ref_cx_targets": {
        "metric": "csat | nps | fcr | aht.",
        "year": "Calendar year the target/benchmark applies to.",
        "segment": "all | residential | commercial.",
        "target_value": "Internal goal, in the metric's native unit (csat/fcr as a %, nps as -100..100, aht in seconds).",
        "jdpower_value": "External J.D. Power benchmark (csat only; NULL otherwise).",
        "acsi_value": "External ACSI benchmark (csat only; NULL otherwise).",
    },
    "dim_program": {
        "program_id": "Program code (PRG-XXXX).",
        "program_name": "Customer-facing program name.",
        "program_type": "EE_rebate (efficiency rebate) | EE_grant (low-income weatherization) | audit (energy assessment) | DR_enrollment (demand response) | DER_incentive (solar) | rate_program (time-of-use rate).",
        "customer_segment": "Eligible segment (residential | commercial).",
        "rebate_amount_usd": "Rebate paid per enrollment in USD.",
        "avg_annual_kwh_saved": "Estimated annual kWh saved per participant.",
        "program_status": "Active | Closed.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_agent": {
        "agent_id": "Agent code (AGT-NNNN).",
        "team_id": "Team the agent belongs to (TEAM-NN).",
        "latest_engagement_score": "Most recent Emplify engagement score (0-100).",
        "latest_enps_score": "Most recent eNPS score (-100 to +100).",
        "latest_career_growth": "Most recent self-reported career-growth score (1-5).",
        "latest_manager_relationship": "Most recent self-reported manager-relationship score (1-5).",
        "latest_recognition": "Most recent self-reported recognition score (1-5).",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_date": {
        "date_key": "The date as a yyyymmdd integer.",
        "date_value": "Native DATE value.",
        "year": "Calendar year.",
        "quarter": "Calendar quarter (1-4).",
        "month": "Calendar month (1-12).",
        "day_of_month": "Day of month (1-31).",
        "day_of_week": "Day of week (Spark convention; 1=Sunday .. 7=Saturday).",
        "day_name": "Full weekday name (Monday, Tuesday, ...).",
        "month_name": "Full month name (January, February, ...).",
        "week_of_year": "ISO week of year (1-52).",
        "is_weekend": "True for Saturday/Sunday.",
        "season": "winter | spring | summer | fall (climate-zone 5A buckets).",
        "tou_day_type": "weekday | weekend (drives the EV-TOU rate peak window).",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_geography": {
        "tract_id": "Census tract identifier (natural key).",
        "county_fips": "Five-digit state+county FIPS code.",
        "county_name": "",
        "primary_city": "City the tract is primarily in.",
        "primary_zip": "Primary ZIP code for the tract.",
        "county_name_lsad": "County name with its legal suffix (TIGER NAMELSAD), e.g. 'Cook County'.",
        "county_land_sqm": "County land area in square meters (TIGER ALAND).",
        "county_water_sqm": "County water area in square meters (TIGER AWATER).",
        "utility_name": "Utility name shown in the app (a neutral placeholder).",
        "state_code": "State code (e.g. 'MI').",
        "climate_zone": "Climate zone (constant '5A').",
        "_ingested_at": _INGESTED_AT,
    },
    # ── Bridges & temporal ──────────────────────────────────────────
    "bridge_customer_hierarchy": {
        "hierarchy_link_id": "",
        "parent_customer_id": "The parent organization (a commercial_parent customer).",
        "child_customer_id": "The subsidiary customer.",
        "relationship_type": "Always 'subsidiary' today.",
        "valid_from": "Start of the relationship.",
        "valid_to": "End of the relationship; NULL while it is current.",
        "is_current": "True while the relationship is current.",
        "_ingested_at": _INGESTED_AT,
    },
    "bridge_customer_account": {
        "customer_account_link_id": "",
        "customer_id": "",
        "account_id": "",
        "valid_from": "Start of the customer's ownership of the account.",
        "valid_to": "End of the ownership; NULL while it is current.",
        "is_current": "True for the account's current owner.",
        "_ingested_at": _INGESTED_AT,
    },
    "hierarchy_version": {
        "hierarchy_version_id": "",
        "root_customer_id": "The parent organization during this period; equals customer_id when there is none.",
        "customer_id": "",
        "account_id": "",
        "premise_id": "",
        "service_point_id": "",
        "meter_id": "NULL when no meter was installed during the period.",
        "valid_from": "Start of the period in which the whole path was unchanged.",
        "valid_to": "End of the period; NULL while it is current.",
        "is_current": "True for today's path.",
        "_ingested_at": _INGESTED_AT,
    },
    "bridge_account_premise": {
        "account_premise_link_id": "",
        "account_premise_link_number": "",
        "account_id": "",
        "account_number": "",
        "premise_id": "",
        "customer_id": "",
        "link_start_date": "Move-in: when the account became responsible for the premise.",
        "link_end_date": "Move-out; NULL while the link is current.",
        "is_current": "True for today's link (the current customer).",
        "link_status": "active | ended.",
        "billing_responsibility_flag": "True if this account was billing-responsible for the premise.",
        "tenancy_type": "owner_occupied | tenant | commercial | vacant (an empty period the landlord was billed for).",
        "link_termination_reason": "move_out | tenant_turnover; NULL while the link is current.",
        "_ingested_at": _INGESTED_AT,
    },
    "bridge_premise_owner": {
        "premise_owner_link_id": "",
        "party_id": "The owner, a customer.",
        "premise_id": "",
        "basis": "owner_pays (a chain's sites, billed to the owner) | owner_occupied (the owner lives there) | landlord_agreement (the tenant pays; owner on file).",
        "display_name": "Readable owner name, set only for a few showcase owners.",
        "owns_from": "Start of ownership.",
        "owns_to": "End of ownership (a sale or transfer); NULL for current owners.",
        "is_current": "True for current owners.",
        "_ingested_at": _INGESTED_AT,
    },
    "meter_installation": {
        "meter_installation_id": "",
        "meter_installation_number": "",
        "meter_id": "",
        "meter_number": "",
        "service_point_id": "",
        "premise_id": "",
        "installation_date": "Date the meter was installed at the service point.",
        "removal_date": "Date the meter was removed (NULL while current).",
        "to_meter_id": "The meter that replaced this one in a swap; NULL for the current installation.",
        "removal_reason_code": "meter_exchange; NULL while installed.",
        "is_current": "True for the meter installed today.",
        "installation_status": "active | removed.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_service_event": {
        "service_event_id": "",
        "event_type": "move_in | move_out | rate_switch | meter_swap.",
        "event_date": "Date the event occurred.",
        "account_id": "NULL for meter swaps.",
        "customer_id": "NULL for meter swaps.",
        "premise_id": "",
        "service_point_id": "NULL for move-ins and move-outs.",
        "service_agreement_id": "Set for rate switches.",
        "meter_id": "Set for meter swaps.",
        "detail": "Event-specific detail string (e.g. to_rate=, tenancy=, to_meter=).",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_customer_history": {
        "customer_sk": "Id of this customer version.",
        "customer_id": "",
        "customer_number": "",
        "customer_type": "Customer type at this version (values as in dim_customer).",
        "n_premises_owned": "Number of premises owned at this version.",
        "customer_class": "Residential | Commercial.",
        "income_band": "Household income band from census data.",
        "household_size": "Household size (residential only).",
        "age_band_hoh": "Age band of head of household.",
        "language_preference": "Preferred language.",
        "tenure": "Housing tenure (own | rent).",
        "liheap_eligible": "LIHEAP eligibility at this version.",
        "customer_since_date": "Date the customer relationship started.",
        "critical_care_flag": "Critical-care status at this version: the attribute this history tracks.",
        "is_prior_customer": "True if a former customer.",
        "effective_from": "Start of this version.",
        "effective_to": "End of this version; NULL for the current one.",
        "is_current": "True for the current version.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_account_history": {
        "account_sk": "Id of this account version.",
        "account_id": "",
        "account_number": "",
        "customer_id": "",
        "premise_id": "The account's premise during this version.",
        "parent_account_id": "For a chain site account, the chain's consolidated-billing account.",
        "account_group": "standard | consolidated_billing | corporate_parent.",
        "customer_class": "Residential | Commercial.",
        "rate_schedule": "Rate code at this version.",
        "autopay_enrolled": "Autopay enrollment at this version.",
        "paperless_enrolled": "Paperless enrollment at this version.",
        "marketing_consent": "Marketing consent at this version.",
        "preferred_channel": "Preferred contact channel at this version.",
        "account_opened_date": "Date the account was opened.",
        "current_status": "active | suspended | closed at this version: the attribute this history tracks.",
        "effective_from": "Start of this version.",
        "effective_to": "End of this version; NULL for the current one.",
        "is_current": "True for the current version.",
        "_ingested_at": _INGESTED_AT,
    },
    "dim_premise_history": {
        "premise_history_id": "",
        "premise_id": "",
        "valid_from": "Start of this attribute version.",
        "valid_to": "End of this version; NULL while it is current.",
        "is_current": "True where valid_to IS NULL.",
        "service_status": "Service status at this version: active | inactive | demolished.",
        "service_class": "Service class at this version: Residential | Commercial.",
        "primary_occupancy": "Primary occupancy type at this version.",
        "building_subtype": "ResStock-aligned building subtype at this version.",
        "_ingested_at": _INGESTED_AT,
    },
    # ── Facts ───────────────────────────────────────────────────────
    "fact_work_order": {
        "work_order_id": "",
        "premise_id": "Always set; service point and meter are NULL for premise-only orders.",
        "service_point_id": "NULL for premise-only orders.",
        "meter_id": "NULL for premise-only orders.",
        "customer_id": "Customer at the premise when the work was done; NULL if it was vacant.",
        "account_id": "Account at the premise when the work was done; NULL if it was vacant.",
        "work_type": "meter_exchange | meter_investigation | premise_inspection | service_disconnect | service_reconnect | new_service | DER_inspection.",
        "status": "open | completed | cancelled.",
        "priority": "routine | urgent | emergency.",
        "created_at": "Timestamp the work order was created.",
        "scheduled_at": "Timestamp the work order was scheduled.",
        "completed_at": "Timestamp the work order was completed (NULL for open orders).",
        "created_date_key": "Created date as a yyyymmdd integer.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_meter_readings_daily": {
        "service_point_id": "",
        "premise_id": "",
        "date_key": "Reading date as a yyyymmdd integer.",
        "reading_date": "Same day as date_key, as a date.",
        "kwh_delivered": "Total kWh delivered for the day (net of DER).",
        "kwh_received": "Total kWh received from PV export for the day.",
        "kwh_base": "Base-load kWh (ResStock-derived, no DER applied).",
        "kwh_ev": "EV-charging kWh contribution.",
        "kwh_pv": "PV-generation kWh.",
        "kwh_hp": "Heat-pump heating kWh contribution.",
        "kwh_tstat_savings": "Demand-response HVAC dampening kWh (negative).",
        "peak_hour_kwh": "Maximum single-hour kWh in the day.",
        "peak_hour_of_day": "Hour 0-23 when the daily peak occurred.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_meter_readings_monthly": {
        "account_id": "",
        "customer_id": "",
        "service_point_id": "",
        "premise_id": "",
        "year": "Calendar year of the reading month.",
        "month": "Calendar month (1-12).",
        "month_end_date_key": "Month end date as a yyyymmdd integer.",
        "month_end_date": "Last day of the month.",
        "kwh_delivered": "Total kWh delivered for the month.",
        "kwh_received": "Total kWh received from PV export for the month.",
        "kwh_base": "Base-load kWh for the month.",
        "kwh_ev": "EV-charging kWh for the month.",
        "kwh_pv": "PV-generation kWh for the month.",
        "kwh_hp": "Heat-pump heating kWh for the month.",
        "kwh_tstat_savings": "Demand-response HVAC dampening kWh for the month (negative).",
        "month_peak_hour_kwh": "Maximum single-hour kWh in the month.",
        "days_in_month_with_data": "Distinct days with readings in the month.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_customer_hourly_load_profile": {
        "service_point_id": "",
        "premise_id": "",
        "year_month": "Aggregation month as yyyy-MM.",
        "day_type": "weekday | weekend.",
        "hour_of_day": "Hour of day (0-23).",
        "avg_kwh": "Average hourly kWh across days in the window.",
        "median_kwh": "Median hourly kWh across days in the window.",
        "p90_kwh": "90th-percentile hourly kWh across days in the window.",
        "max_kwh": "Maximum hourly kWh across days in the window.",
        "n_days_in_window": "Distinct days contributing to this (month, day_type, hour) cell.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_customer_billing": {
        "bill_id": "",
        "account_id": "",
        "customer_id": "",
        "service_agreement_id": "",
        "service_point_id": "",
        "rate_schedule": "Rate code applied to the bill.",
        "bill_period_start": "First day of the billing period.",
        "bill_period_end": "Last day of the billing period.",
        "date_key": "Bill period end as a yyyymmdd integer.",
        "bill_date": "Bill issuance date.",
        "due_date": "Payment due date.",
        "total_kwh": "Total kWh billed in the period.",
        "peak_kwh": "TOU peak-hour kWh.",
        "offpeak_kwh": "TOU off-peak kWh.",
        "peak_demand_kw": "Peak hourly demand in kW (commercial demand-charge basis).",
        "exported_kwh": "PV export kWh in the period.",
        "service_charge": "Fixed monthly service charge in USD.",
        "energy_charge": "Volumetric energy charge in USD.",
        "demand_charge": "Commercial demand charge in USD.",
        "pscr_adjustment": "Power Supply Cost Recovery adjustment in USD.",
        "net_metering_credit": "Net-metering credit for PV export in USD (negative).",
        "current_charges": "Sum of bill line items in USD.",
        "payment_status": "paid_on_time | paid_late | paid_partial | unpaid.",
        "unpaid_carry": "Portion of this bill carried to the next month in USD.",
        "previous_balance": "Carried arrears from prior bills in USD.",
        "total_amount_due": "current_charges plus previous_balance in USD.",
        "yoy_kwh_change_pct": "Fractional kWh change vs the same month last year (NULL if no prior).",
        "yoy_bill_change_pct": "Fractional charges change vs the same month last year (NULL if no prior).",
        "bill_shock_pct": "Fractional charges change vs the trailing-12-month average (NULL if no trailing).",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_payment_history": {
        "payment_id": "",
        "bill_id": "The bill this payment is against.",
        "account_id": "",
        "customer_id": "",
        "payment_status": "paid_on_time | paid_late | paid_partial | unpaid.",
        "amount_paid": "Amount paid in USD.",
        "days_late": "Days late (negative = early, 0 = on time, positive = late; NULL if unpaid).",
        "payment_date": "Date paid (NULL if unpaid).",
        "payment_date_key": "Payment date as a yyyymmdd integer.",
        "payment_method": "Payment method (autopay | online_portal | mail_check | ...).",
        "lateness_bucket": "unpaid | on_time_or_early | late_1_7 | late_8_30 | late_31_plus.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_customer_complaints": {
        "complaint_id": "",
        "customer_id": "",
        "account_id": "",
        "premise_id": "NULL when the complaint can't be tied to one premise; premise_attribution_method says how it was resolved.",
        "premise_attribution_method": "How premise_id was resolved: driver_outage | driver_bill | unique_account_link | unresolved.",
        "complaint_date": "Date the complaint was filed.",
        "date_key": "Complaint date as a yyyymmdd integer.",
        "channel": "phone | online_chat | email | social_media | in_person | mail.",
        "category": "billing | billing_process | customer_service | outage | program | service_quality.",
        "sub_category": "Specific issue within the category.",
        "severity": "low | medium | high.",
        "sentiment_label": "very_negative | negative | mixed.",
        "driver_bill_id": "The bill that prompted the complaint; NULL if it wasn't bill-driven.",
        "driver_outage_id": "The outage that prompted the complaint; NULL if it wasn't outage-driven.",
        "assigned_agent_id": "Agent assigned to handle the complaint.",
        "resolution_status": "open | in_progress | resolved | escalated.",
        "resolution_minutes": "Minutes to resolve (NULL if open).",
        "triggering_bill_amount": "Charges on the triggering bill in USD.",
        "trailing_12_avg_bill": "Trailing-12-month average bill in USD for context.",
        "bill_shock_pct": "Fractional bill shock vs trailing average at complaint time.",
        "outages_count_30d": "Outages in the 30 days before the complaint.",
        "outage_minutes_30d": "Total outage minutes in the 30 days before the complaint.",
        "verbatim_language": "Language of the verbatim text (en | es).",
        "verbatim_text": "LLM-generated complaint narrative.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_outage_events": {
        "outage_id": "",
        "circuit_id": "Synthetic distribution-feeder identifier.",
        "started_at": "Outage start timestamp (UTC).",
        "ended_at": "Outage restoration timestamp (UTC).",
        "started_date_key": "Started date as a yyyymmdd integer.",
        "duration_minutes": "Minutes from start to restoration.",
        "duration_bucket": "short_<=30m | medium_31_120m | long_2_6h | extended_6_24h | major_24h_plus.",
        "cause_code": "CIM cause (equipment_failure | vegetation | weather | animal | vehicle | planned_maintenance | unknown).",
        "weather_category": "clear | heat_wave | ice_storm | wind_storm | severe_weather.",
        "affected_customer_count": "Number of customers affected.",
        "is_major_event_day": "True on a major event day (an approximation of the IEEE 1366 rule).",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_outage_customer_impact": {
        "impact_id": "",
        "outage_id": "",
        "customer_id": "",
        "service_point_id": "",
        "circuit_id": "Distribution-feeder identifier (denormalized).",
        "affected_start": "When this customer lost service.",
        "affected_end": "When this customer was restored.",
        "affected_date_key": "Affected date as a yyyymmdd integer.",
        "minutes_out": "Customer-experienced outage duration in minutes.",
        "priority_restoration_flag": "True for critical-care priority restoration.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_active_outage_event": {
        "active_outage_id": "",
        "circuit_id": "Downed distribution-feeder identifier.",
        "snapshot_at": "The demo 'now' — the instant this real-time OMS snapshot represents.",
        "started_at": "When the feeder went down (before snapshot_at).",
        "minutes_out_so_far": "Minutes elapsed from started_at to snapshot_at.",
        "estimated_restoration_at": "Projected restoration timestamp (after snapshot_at).",
        "eta_minutes": "Estimated minutes from now to restoration.",
        "cause_code": "Storm-dominated cause (weather | vegetation | equipment_failure | animal | unknown).",
        "weather_category": "ice_storm | wind_storm | clear.",
        "affected_customer_count": "Planned customers out on the feeder (60-100% of circuit).",
        "n_customers_out": "Actual fanned-out currently-out customer count (from fact_active_outage_customer_impact).",
        "n_critical_care_out": "Currently-out customers with critical-care priority.",
        "crew_status": "Restoration state: assessing | dispatched | en_route | on_site.",
        "is_major_event_day": "True for large incidents (affected > 200) or long restoration (eta > 360m).",
        "centroid_lat": "Latitude centroid of the impacted premises (for map marker placement).",
        "centroid_lon": "Longitude centroid of the impacted premises (for map marker placement).",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_active_outage_customer_impact": {
        "impact_id": "",
        "active_outage_id": "",
        "customer_id": "",
        "service_point_id": "",
        "premise_id": "",
        "circuit_id": "Downed distribution-feeder identifier (denormalized).",
        "snapshot_at": "The demo 'now'.",
        "out_since": "When this customer lost power (= active_outage_event.started_at).",
        "estimated_restoration_at": "Projected restoration timestamp for this customer.",
        "minutes_out_so_far": "Minutes this customer has been out as of the snapshot.",
        "priority_restoration_flag": "True for critical-care priority restoration.",
        "still_out": "Always true — the table is the set of currently-out customers.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_csr_interactions": {
        "interaction_id": "",
        "customer_id": "",
        "account_id": "",
        "complaint_id": "The complaint behind the interaction; NULL for inquiries.",
        "media_type": "voice | chat | email | sms.",
        "direction": "inbound | outbound.",
        "started_at": "Session start timestamp (UTC).",
        "started_date_key": "Started date as a yyyymmdd integer.",
        "queue": "BIL_INBOUND | BIL_PAYMENT_PLAN | CSR_GENERAL | MOVE_START_STOP | OUT_RESTORATION | PRG_DSM | TECH_FIELD.",
        "wait_time_seconds": "Queue wait time in seconds.",
        "talk_time_seconds": "Talk time with the agent in seconds.",
        "hold_time_seconds": "Hold time within the session in seconds.",
        "acw_seconds": "After-call work time in seconds.",
        "transfer_count": "Number of transfers during the session.",
        "handle_time_seconds": "Total handle time in seconds (talk + hold + acw).",
        "abandoned_flag": "True if the customer hung up before agent connect.",
        "disposition_code": "Outcome, e.g. resolved_first_call, escalated_supervisor, tech_dispatched.",
        "ivr_path": "IVR menu navigation trace.",
        "agent_id": "",
        "csat_score_1_5": "Post-call CSAT score (1-5).",
        "interaction_source": "complaint | inquiry.",
        "first_call_resolution_flag": "True if no transfer and a resolved disposition.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_survey_responses": {
        "survey_response_id": "",
        "source_system": "qualtrics | sqm.",
        "survey_id": "Qualtrics survey id (NULL for SQM rows).",
        "survey_type": "nps_relationship | csat_transactional | sqm_call_evaluation.",
        "customer_id": "",
        "response_date": "Date of the response/evaluation.",
        "response_date_key": "Response date as a yyyymmdd integer.",
        "score_0_10": "Unified 0-10 score (NPS direct; CSAT mapped from 1-5; SQM mapped from total_score/10).",
        "nps_bucket": "promoter (9-10) | passive (7-8) | detractor (<=6).",
        "outage_minutes_prior_90d": "Trailing-90-day outage minutes (Qualtrics NPS only).",
        "outage_events_prior_90d": "Trailing-90-day outage events (Qualtrics NPS only).",
        "complaint_count_prior_90d": "Trailing-90-day complaint count (Qualtrics NPS only).",
        "comment_text": "LLM-generated open-ended comment (Qualtrics NPS only).",
        "comment_sentiment": "positive | neutral | negative, from score_0_10 (Qualtrics NPS rows with a comment only).",
        "comment_theme": "Theme of comment_text, from the complaint category taxonomy (Qualtrics NPS rows with a comment only).",
        "interaction_id": "The evaluated call (SQM rows only).",
        "agent_id": "The evaluated agent (SQM rows only).",
        "sqm_total_score": "SQM 0-100 total score (SQM rows only).",
        "sqm_fcr_flag": "SQM First-Call-Resolution flag (SQM rows only).",
        "sqm_greeting_score": "SQM greeting sub-score, 0-5 (SQM rows only).",
        "sqm_empathy_score": "SQM empathy sub-score, 0-5 (SQM rows only).",
        "sqm_knowledge_score": "SQM knowledge sub-score, 0-5 (SQM rows only).",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_survey_invitations": {
        "survey_id": "NPS survey id, as in fact_survey_responses.",
        "period_date_key": "Survey launch date as a yyyymmdd integer (not the response date).",
        "segment": "residential | commercial customer class of the invited customer.",
        "n_invited": "Count of customers invited (sampled) for this survey/segment.",
        "n_responded": "Count of those invited who went on to respond.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_social_mentions": {
        "mention_id": "",
        "customer_id": "The customer the post was matched to (see match_confidence_band).",
        "platform": "twitter | facebook | google_review | yelp.",
        "posted_at": "Post timestamp.",
        "posted_date_key": "Posted date as a yyyymmdd integer.",
        "source_complaint_id": "The complaint behind the post; NULL if it wasn't about a complaint.",
        "source_outage_id": "The outage behind the post; NULL if it wasn't about an outage.",
        "post_driver": "complaint_unresolved | major_outage | baseline_unprompted.",
        "category": "Top-level issue category.",
        "sub_category": "Specific issue within the category.",
        "sentiment_label": "very_negative | negative | mixed | positive.",
        "reach_estimate": "Estimated audience size.",
        "engagement_count": "Likes plus shares plus replies.",
        "mention_text": "LLM-generated post text.",
        "match_confidence_band": "Fuzzy-match confidence band (high | medium | low).",
        "match_score": "Numeric fuzzy-match confidence (0-1).",
        "matching_method": "Method that produced the customer match (handle_exact | name_plus_city | ...).",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_program_enrollment": {
        "enrollment_id": "",
        "customer_id": "",
        "program_id": "",
        "enrollment_date": "Date the customer enrolled.",
        "enrollment_date_key": "Enrollment date as a yyyymmdd integer.",
        "completion_date": "Completion date (NULL if not yet completed).",
        "rebate_paid_usd": "Rebate paid to the customer, in USD.",
        "kwh_saved_estimate": "Estimated annual kWh saved.",
        "enrollment_status": "active (ongoing) | completed.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_der_adoption": {
        "customer_id": "The premise's current customer.",
        "device_type": "EV | PV (rooftop solar) | HEAT_PUMP | SMART_TSTAT (smart thermostat).",
        "install_date_alt": "Reserved placeholder column from the UNION schema (always NULL).",
        "install_date": "Date the device was installed.",
        "system_size_kwh_or_dc": "EV battery kWh / PV kW DC / HP tons / NULL for thermostat.",
        "device_subtype": "Type-specific subtype (vehicle class / inverter type / dispatch mode / HP type / thermostat brand).",
        "extra_attr": "Type-specific attribute (e.g. TOU enrollment for EV, net-metered flag for PV).",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_digital_engagement": {
        "event_id": "",
        "event_type": "portal_session | payment_succeeded | payment_failed | paperless_enrolled | ...",
        "customer_id": "",
        "account_id": "Set for portal sessions only.",
        "event_timestamp": "When the session started or the event happened.",
        "event_date_key": "Event date as a yyyymmdd integer.",
        "platform": "web | ios | android (portal sessions only).",
        "duration_seconds": "Session duration in seconds (portal sessions only).",
        "entry_page_or_subtype": "Entry page for sessions; payment method for payment events.",
        "outcome": "Session outcome (paid_bill / viewed_only / ...).",
        "success_flag": "True if the event succeeded.",
        "failure_reason": "Reason for failure (when success_flag is false).",
        "bill_id": "The bill paid, for payment events.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_assistance_enrollment": {
        "enrollment_id": "",
        "program_type": "liheap | payment_plan | critical_care.",
        "customer_id": "",
        "enrollment_date": "Date the customer enrolled.",
        "enrollment_date_key": "Enrollment date as a yyyymmdd integer.",
        "program_subtype": "Type-specific subtype (LIHEAP program year / payment-plan term / critical-care equipment).",
        "benefit_amount_usd": "Benefit amount in USD (LIHEAP and payment-plan rows only).",
        "status": "liheap: approved | pending | denied. payment_plan: active | completed | cancelled | defaulted. critical_care: active | lapsed.",
        "detail_attr": "Type-specific detail string.",
        "_ingested_at": _INGESTED_AT,
    },
    "fact_legacy_cx_snapshot": {
        "snapshot_id": "",
        "customer_id": "",
        "snapshot_date": "End-of-quarter snapshot date.",
        "snapshot_date_key": "Snapshot date as a yyyymmdd integer.",
        "marketing_segment": "SAP marketing segmentation.",
        "satisfaction_tier": "SAP satisfaction tier (TIER_DELIGHTED .. TIER_AT_RISK).",
        "lifetime_value_usd": "SAP lifetime-value estimate in USD.",
        "churn_risk_score_0_100": "SAP churn-risk score (0-100).",
        "churn_risk_band": "low | medium | high.",
        "last_contact_date": "Most recent customer contact per SAP.",
        "email_marketing_consent": "Opted in to email marketing (legacy CRM).",
        "phone_marketing_consent": "Opted in to phone marketing (legacy CRM).",
        "direct_mail_consent": "Opted in to direct-mail marketing (legacy CRM).",
        "source_system": "Source system (constant 'sap_crm_legacy').",
        "_ingested_at": _INGESTED_AT,
    },
    # ── Config and internal history targets ─────────────────────────
    "curated_demo_config": {
        "as_of_date": "The demo's \"today\". \"Last N days\" = BETWEEN date_sub(as_of_date, N) AND as_of_date.",
        "history_months": "Months of history the app shows, ending at as_of_date.",
        "complaint_window_days": "Days in the complaint lookback (complaints \"in the last N days\").",
        "billing_lookback_months": "How many months of bills the app looks back over.",
    },
    "dim_customer_scd2": {
        "customer_type": "Customer type at this version (values as in dim_customer).",
        "customer_class": "Residential | Commercial.",
        "income_band": "Household income band from census data.",
        "is_prior_customer": "True if a former customer.",
        "critical_care_flag": "Critical-care status at this version: the attribute this history tracks.",
    },
    "dim_account_scd2": {
        "current_status": "active | suspended | closed at this version: the attribute this history tracks.",
        "customer_class": "Residential | Commercial.",
    },
    # ── Benchmark ───────────────────────────────────────────────────
    "peer_monthly_usage_benchmark": {
        "peer_building_subtype": "Peer-group building type.",
        "peer_sqft_band": "Peer-group square-footage band.",
        "year": "Calendar year of the benchmark month.",
        "month": "Calendar month (1-12).",
        "peer_avg_kwh": "Average monthly kWh delivered across the peer group (peer group = each account's own premise size/type).",
        "peer_p50_kwh": "Median (50th-percentile) monthly kWh across the peer group.",
        "peer_p75_kwh": "75th-percentile monthly kWh across the peer group.",
        "peer_p90_kwh": "90th-percentile monthly kWh across the peer group.",
        "peer_n_customers": "Distinct accounts (≈ sites) in the peer group for the month.",
        "_ingested_at": _INGESTED_AT,
    },
}

# Raw and ingest tables (src/10_ingest, src/20_synthetic): only the columns
# whose meaning isn't plain from the name. They live in the same schema, and
# this notebook runs after their pipelines.
RAW_COLUMN_COMMENTS = {
    "curated_buildings": {
        "occupancy_class": 'FEMA occupancy class: Residential | Commercial | Industrial | Education | Government | Agriculture | Assembly | Utility and Misc | Unclassified.',
        "state_code": 'Two-letter US state code.',
        "zip_code": 'Five-digit ZIP code.',
    },
    "raw_account_changes": {
        "customer_class": 'Residential | Commercial.',
        "current_status": 'Account status as of this version: active | suspended | closed.',
        "operation": 'INSERT for the account as opened, UPDATE for a later status change.',
        "change_ts": 'When this version takes effect.',
    },
    "raw_account_premise_link": {
        "tenancy_type": 'owner_occupied | tenant | commercial | vacant.',
        "link_status": 'active | ended.',
        "link_termination_reason": 'Why the link ended: move_out | tenant_turnover; NULL while active.',
        "billing_responsibility_flag": 'True when this account was the party billed for the premise.',
        "is_current": 'True for the row in effect today.',
    },
    "raw_active_outage_customer_impact": {
        "priority_restoration_flag": 'True when the customer is registered for critical care, so is restored first.',
    },
    "raw_active_outage_event": {
        "cause_code": 'equipment_failure | vegetation | weather | animal | vehicle | planned_maintenance | unknown.',
        "weather_category": 'Weather during the outage: clear | wind_storm | ice_storm | severe_weather | heat_wave.',
        "is_major_event_day": 'Major event day: the outage affected over 5,000 customers or lasted over 24 hours (an approximation of IEEE 1366).',
        "crew_status": 'Restoration crew: dispatched | en_route | on_site | assessing.',
    },
    "raw_critical_care_registration": {
        "medical_equipment_type": 'oxygen_concentrator | cpap | dialysis | ventilator | iv_pump | feeding_pump | other.',
        "physician_signed_flag": 'True when a physician has certified the registration.',
    },
    "raw_customer": {
        "customer_type": 'residential | commercial_standalone | commercial_chain (one business, several sites) | commercial_subsidiary | commercial_parent (organization above subsidiaries, no premise) | landlord_portfolio.',
        "customer_class": 'Residential | Commercial.',
        "income_band": 'Household income: under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k.',
        "is_prior_customer": 'True for a customer who has moved out (their account is closed).',
        "critical_care_flag": 'Registered as depending on powered medical equipment; gets priority restoration.',
        "tenure": 'own | rent.',
        "archetype": 'Hidden behaviour profile that drives the simulation (e.g. cost_stressed, tech_forward). Internal: never shown to demo users.',
        "n_premises_owned": 'Premises this customer is responsible for; more than 1 only for chains, subsidiaries and parents.',
    },
    "raw_customer_account": {
        "customer_class": 'Residential | Commercial.',
        "current_status": 'active | suspended | closed.',
    },
    "raw_customer_billing": {
        "payment_status": 'paid_on_time | paid_late | paid_partial | unpaid.',
        "pscr_adjustment": 'Power supply cost recovery charge, USD ($0.013 per kWh).',
        "unpaid_carry": 'Unpaid amount from earlier bills carried onto this one, USD.',
        "net_metering_credit": 'Credit for rooftop PV exported to the grid, USD (zero or negative).',
        "peak_kwh": 'Energy used in on-peak hours, kWh.',
        "offpeak_kwh": 'Energy used in off-peak hours, kWh.',
        "peak_demand_kw": 'Highest hourly demand in the period, kW.',
    },
    "raw_customer_changes": {
        "customer_type": 'residential | commercial_standalone | commercial_chain (one business, several sites) | commercial_subsidiary | commercial_parent (organization above subsidiaries, no premise) | landlord_portfolio.',
        "customer_class": 'Residential | Commercial.',
        "income_band": 'Household income: under_25k | 25k_50k | 50k_100k | 100k_200k | over_200k.',
        "is_prior_customer": 'True for a customer who has moved out (their account is closed).',
        "critical_care_flag": 'Critical-care registration as of this version.',
        "operation": 'INSERT for the starting profile, UPDATE for a later change.',
        "change_ts": 'When this version takes effect.',
    },
    "raw_customer_complaint_event": {
        "sub_category": 'Specific issue, e.g. high_bill_dispute, unexpected_charges, payment_plan_request, extended_outage, restoration_delay, frequent_outages, voltage_fluctuation, long_hold_time, rude_agent.',
        "resolution_status": 'resolved | escalated | open.',
        "bill_shock_pct": "Triggering bill vs the account's trailing 12-month average, as a fraction: 0.30 = 30% higher. 0 when there is no history.",
    },
    "raw_der_customer": {
        "customer_class": 'Residential | Commercial.',
        "has_ev": 'True when the premise has an electric vehicle charging here.',
        "has_pv": 'True when the premise has rooftop solar PV.',
        "has_heat_pump": 'True when the premise has a heat pump.',
        "has_smart_thermostat": 'True when the premise has a smart thermostat.',
        "ev_vehicle_class": 'BEV (battery electric) | PHEV (plug-in hybrid); NULL without an EV.',
        "pv_inverter_type": 'string_inverter | microinverter; NULL without PV.',
        "hp_type": 'air_source | ground_source; NULL without a heat pump.',
    },
    "raw_digital_event": {
        "event_type": 'payment_succeeded | payment_failed | paperless_enrolled | paperless_unenrolled | mobile_app_installed | password_reset | outage_text_alert_optin.',
        "success_flag": 'False only for a failed payment.',
        "failure_reason": 'Why a payment failed: insufficient_funds | card_expired | no_attempt; NULL otherwise.',
        "payment_method": 'For payment events: autopay | online_portal | online_onetime | text_to_pay | phone | mail_check | in_person; NULL when unpaid.',
    },
    "raw_dsm_enrollment": {
        "enrollment_status": 'enrolled (still active) | completed.',
    },
    "raw_dsm_program": {
        "program_type": 'EE_rebate | EE_grant | audit | DR_enrollment (demand response) | DER_incentive | rate_program.',
        "program_status": 'Active | Closed.',
        "customer_segment": 'Who the program is for: residential | commercial.',
    },
    "raw_emplify_agent_engagement": {
        "engagement_score": 'Emplify engagement score, 0-100.',
        "enps_score": 'Employee net promoter score, -100 to 100.',
    },
    "raw_emplify_team_pulse": {
        "pulse_score": 'Weekly team pulse score, 0-100.',
        "response_rate_pct": 'Share of the team that answered the pulse survey, 0-100 %.',
    },
    "raw_interaction": {
        "media_type": 'voice | chat | email | sms.',
        "disposition_code": 'How the contact ended, e.g. resolved_first_call, inquiry_resolved, tech_dispatched, escalated_supervisor, callback_scheduled.',
        "abandoned_flag": 'True when the customer hung up or left before an agent answered.',
    },
    "raw_interaction_event": {
        "event_type": 'queue_entered | agent_answered | hold_started | hold_ended | transfer | acw_started (after-call work) | wrap_completed.',
    },
    "raw_iperceptions_snapshot": {
        "task_completed_flag": 'Whether the visitor said they did what they came to the website to do.',
        "completion_rate_pct": 'Share of the intercept survey the visitor completed, 0-100 %.',
    },
    "raw_landlord_portfolio": {
        "is_vacancy_showcase": 'True for the premise that stands vacant, with the landlord briefly billed.',
        "is_divestiture_showcase": 'True for the premise the landlord sells during the window.',
    },
    "raw_liheap_enrollment": {
        "benefit_status": 'approved | pending | denied.',
        "payment_assistance_type": 'heating_assistance | cooling_assistance | crisis_assistance | weatherization_referral.',
    },
    "raw_load_profiles": {
        "building_type": 'ResStock or ComStock building type of the load shape, e.g. single-family_detached, mediumoffice.',
        "in_comstock_building_type": 'ComStock building type for commercial load shapes (e.g. MediumOffice); NULL for residential.',
    },
    "raw_load_profiles_tidy": {
        "building_type": 'ResStock or ComStock building type of the load shape, e.g. single-family_detached, mediumoffice.',
        "in_comstock_building_type": 'ComStock building type for commercial load shapes (e.g. MediumOffice); NULL for residential.',
        "load_shape": 'Electricity end use the value is for (an out_electricity_* column of the wide table).',
        "value": 'End-use energy in the interval, kWh, summed over the modelled building stock: a shape to scale, not one building.',
    },
    "raw_meter": {
        "is_replacement": 'True for a meter installed in place of an earlier one during the meter swap.',
        "meter_seq": 'Order of meters at the service point: 1 = original, 2 = replacement.',
    },
    "raw_meter_installation": {
        "installation_status": 'active | removed.',
        "is_current": 'True for the row in effect today.',
        "removal_reason_code": 'meter_exchange; NULL while installed.',
    },
    "raw_meter_readings": {
        "timestamp_utc": 'Hour of the reading, in local standard time despite the name.',
        "kwh_delivered": 'Energy delivered from the grid in the hour, kWh, net of rooftop PV: what billing sees.',
        "kwh_received": 'Rooftop PV energy exported to the grid in the hour, kWh.',
        "kwh_base": 'Building load without any DER, kWh.',
        "kwh_ev": 'EV charging load, kWh.',
        "kwh_pv": 'Rooftop PV generation, kWh.',
        "kwh_hp": 'Heat-pump load, kWh.',
        "kwh_tstat_savings": 'Smart-thermostat demand-response reduction, kWh (negative; summer weekdays 4-8 pm).',
    },
    "raw_outage_customer_impact": {
        "priority_restoration_flag": 'True when the customer is registered for critical care, so is restored first.',
    },
    "raw_outage_event": {
        "cause_code": 'equipment_failure | vegetation | weather | animal | vehicle | planned_maintenance | unknown.',
        "weather_category": 'Weather during the outage: clear | wind_storm | ice_storm | severe_weather | heat_wave.',
        "is_major_event_day": 'Major event day: the outage affected over 5,000 customers or lasted over 24 hours (an approximation of IEEE 1366).',
    },
    "raw_payment_history": {
        "payment_status": 'paid_on_time | paid_late | paid_partial | unpaid.',
        "payment_method": 'autopay | online_portal | online_onetime | text_to_pay | phone | mail_check | in_person; NULL when unpaid.',
    },
    "raw_payment_plan": {
        "plan_status": 'active | completed | defaulted (a missed payment) | cancelled.',
    },
    "raw_premise_customer_map": {
        "customer_type": "Type of the premise's current customer, as in raw_customer.customer_type.",
        "occupancy_class": 'Residential | Commercial.',
        "has_prior_customer": 'True when a previous occupant moved out of this premise; NULL otherwise.',
        "is_hero_chain": 'True for premises of chains promoted to a parent organization with subsidiaries.',
        "mover_role": 'For a customer relocating within the territory: origin (moved out) | destination (moved in).',
        "second_home_primary_premise_id": "Set on a second home: the customer's primary premise.",
    },
    "raw_premise_service_attrs": {
        "service_class": 'Residential | Commercial.',
        "service_status": 'active | disconnected.',
    },
    "raw_premises": {
        "occupancy_class": 'Residential | Commercial.',
        "hvac_system_type": 'Cooling system: central_ac | window_units | rooftop_unit | no_cooling.',
        "envelope_quality": 'Insulation and air-tightness: high | medium | low.',
        "zip_code": 'Five-digit ZIP code; NULL where the source has none.',
        "source_building_id": 'Building id in FEMA USA Structures.',
    },
    "raw_qualtrics_invitation": {
        "responded_flag": 'True when the invited customer answered the survey.',
    },
    "raw_qualtrics_response": {
        "survey_type": 'nps_relationship | csat_transactional.',
        "nps_bucket": 'promoter (9-10) | passive (7-8) | detractor (0-6).',
    },
    "raw_qualtrics_survey": {
        "survey_type": 'nps_relationship (quarterly) | csat_transactional (post-call) | custom_outage | custom_dsm | custom_move.',
    },
    "raw_sap_cx_history_snapshot": {
        "marketing_segment": 'SAP CRM segment, e.g. RES_STANDARD, RES_VALUE, RES_BUDGET, RES_PREMIUM, COMM_SMB, COMM_KEY_ACCT.',
        "satisfaction_tier": 'TIER_DELIGHTED | TIER_SATISFIED | TIER_NEUTRAL | TIER_DISSATISFIED | TIER_AT_RISK.',
    },
    "raw_service_agreement": {
        "is_current": 'True for the row in effect today.',
        "termination_reason": 'Why the agreement ended: account_closed | rate_change | account_reassignment; NULL while in effect.',
        "agreement_seq": "Order of the account's agreements over time (1 = first).",
    },
    "raw_service_point": {
        "service_point_type": 'residential_single_meter | commercial_small | commercial_large (sub-metered).',
        "phase_code": 'single_phase | three_phase.',
        "is_smart_meter": 'True when the point has a smart (interval) meter.',
        "n_service_points": 'Service points at the same service location (2-5 for a sub-metered building, else 1).',
    },
    "raw_social_match": {
        "match_score": "Confidence that the post is this customer's, 0-1.",
        "confidence_band": 'high (0.85-0.99) | medium (0.55-0.85) | low (0.20-0.55).',
        "matching_method": 'handle_exact | name_plus_city | profile_keywords | content_keywords | name_only | weak_geo_inference.',
    },
    "raw_social_mention": {
        "sub_category": 'Issue the post is about, as for complaints (e.g. restoration_delay, extended_outage), or general_feedback.',
    },
    "raw_sqm_call_evaluation": {
        "fcr_flag": 'First-call resolution: resolved on this call with no transfer.',
        "greeting_score": 'Evaluator score for the greeting, 1-5.',
        "empathy_score": 'Evaluator score for empathy, 1-5.',
        "knowledge_score": 'Evaluator score for product knowledge, 1-5.',
        "total_score": 'Overall QA score, 0-100.',
    },
    "raw_weather_hourly": {
        "geoid": 'County FIPS code (state + county) the weather series is for.',
        "timestamp_utc": 'Hour, in local standard time despite the name, so it lines up with the load-shape hours.',
        "temperature_c": 'Dry-bulb air temperature, °C.',
        "relative_humidity_pct": 'Relative humidity, 0-100 %.',
        "wind_speed_m_s": 'Hourly mean wind speed, m/s.',
        "ghi_w_m2": 'Global horizontal irradiance, W/m².',
        "dni_w_m2": 'Direct normal irradiance, W/m².',
        "dhi_w_m2": 'Diffuse horizontal irradiance, W/m².',
    },
    "raw_work_order": {
        "work_type": 'meter_investigation | meter_exchange | premise_inspection | DER_inspection | service_reconnect | service_disconnect | new_service.',
    },
    "weather_calendar_map": {
        "source_date": '2018 date whose weather and load shapes this display date uses.',
        "kwh_scale": 'Year-over-year usage multiplier applied to that date (about 0.95-1.04).',
    },
}
COLUMN_COMMENTS.update(RAW_COLUMN_COMMENTS)

# Serving columns computed in the serving SQL (the rest inherit their source
# column's comment). The v1 SQL is frozen, so they're set here.
SERVING_COLUMN_COMMENTS = {
    "serving_account_profile_v1_src": {
        "has_header": "True when the account has a current premise, service point and customer, so the drawer can show its header.",
        "high_user_flag": "Average monthly kWh at this account's own premise above the 75th percentile of similar premises.",
        "complaint_risk_pct": "Predicted chance of a complaint in the next 30 days, in percent (0–100).",
        "ev_probability_pct": "Predicted chance the premise has an electric vehicle, in percent (0–100).",
        "ev_likely_flag": "Likely has an EV: ev_probability_pct of 50 or more.",
    },
    "serving_premise_profile_v1_src": {
        "pv_probability_pct": "Predicted chance the premise has rooftop solar, in percent (0–100).",
        "pv_likely_flag": "Likely has rooftop solar: the model's probability at or above the threshold chosen at scoring time (not a fixed 50%).",
    },
    "serving_map_premise_v1_src": {
        "is_currently_out": "The premise is in an active outage right now.",
        "complaints_customer_90d": "Complaints by the premise's customer in the last 90 days, all their premises included (the customer-grain complaint layer).",
        "complaints_premise_90d": "Complaints tied to this premise in the last 90 days (the premise-grain complaint layer).",
        "complaints_unmapped_90d": "The customer's complaints in the last 90 days that can't be tied to one premise.",
        "outage_minutes_premise_90d": "Minutes this premise was without power in the last 90 days.",
        "enrolled_any": "The customer has an active or completed program enrollment.",
        "customer_premise_count": "Premises the customer has in the territory; above 1, the map counts the customer once per cell.",
        "attention_score": "Priority for the map's dot order and top list: payment-stressed 4, high churn risk 3, complaints in 90 days up to 5, 3+ hours out in 90 days 2, critical care 2.",
    },
    "serving_map_premise_program_v1_src": {
        "has_der": "The premise has a device of the kind the program targets (EV, rooftop solar, heat pump or smart thermostat).",
    },
    "serving_service_events_v1_src": {
        "is_premise_current_account": "The event's account is the premise's current account; false marks a previous customer's event.",
    },
    "serving_recommendations_v1_src": {
        "relevance_score": "How well the program fits this account (higher first): points for matching usage, heating fuel, engagement, building envelope or a detected device.",
    },
    "serving_owner_portfolio_v1_src": {
        "tenancy_type": "owner_occupied | tenant | commercial | vacant (no current occupant).",
    },
}


# The other serving columns are their source columns passed through. A
# serving view keeps the column comments it got when it was created, so a
# later rewrite of the source never reaches it: copy them here. Each view
# looks a column up in its own sources (the "Sources:" line of its SQL
# header, main source first) and takes the first source that has it, even if
# that source cleared it on purpose. The explicit entries above win.
SERVING_SOURCES = {
    "serving_account_premise_links_v1_src": ["dim_account", "dim_customer", "bridge_account_premise", "dim_premise", "dim_service_point"],
    "serving_account_profile_v1_src": ["dim_account", "account_current_premise", "dim_customer", "dim_premise", "dim_service_point", "bridge_account_premise", "bridge_customer_hierarchy", "fact_customer_billing", "peer_monthly_usage_benchmark", "curated_demo_config"],
    "serving_active_outages_v1_src": ["hierarchy_version", "dim_customer", "fact_active_outage_customer_impact", "fact_active_outage_event"],
    "serving_bills_v1_src": ["fact_customer_billing", "fact_payment_history", "dim_service_point", "dim_premise", "dim_account", "peer_monthly_usage_benchmark"],
    "serving_complaints_v1_src": ["fact_customer_complaints", "dim_premise", "dim_account", "dim_customer", "curated_demo_config"],
    "serving_customer_locations_v1_src": ["bridge_account_premise", "dim_account", "dim_customer", "dim_premise_h3", "dim_service_point"],
    "serving_customer_premises_v1_src": ["bridge_account_premise", "dim_customer", "dim_premise", "dim_service_point", "dim_premise_h3"],
    "serving_customer_tenancies_v1_src": ["hierarchy_version", "dim_customer", "dim_premise"],
    "serving_demo_config_v1_src": ["curated_demo_config"],
    "serving_der_devices_v1_src": ["fact_der_adoption", "dim_premise"],
    "serving_der_opportunities_v1_src": ["dim_account", "account_current_premise", "fact_der_adoption", "fact_program_enrollment", "dim_program"],
    "serving_map_active_outage_v1_src": ["fact_active_outage_customer_impact", "fact_active_outage_event", "serving_map_premise_v1_src", "dim_customer"],
    "serving_map_premise_program_v1_src": ["serving_map_premise_v1_src", "dim_program", "fact_program_enrollment", "fact_der_adoption"],
    "serving_map_premise_theme_v1_src": ["serving_map_premise_v1_src", "fact_customer_complaints", "curated_demo_config"],
    "serving_map_premise_v1_src": ["dim_premise_h3", "bridge_account_premise", "dim_account", "dim_customer", "fact_customer_complaints", "fact_outage_customer_impact", "fact_program_enrollment", "fact_active_outage_customer_impact", "curated_demo_config"],
    "serving_meter_installations_v1_src": ["meter_installation", "dim_service_point", "dim_premise", "dim_meter"],
    "serving_outage_impacts_v1_src": ["fact_outage_customer_impact", "fact_outage_events", "dim_premise", "dim_customer"],
    "serving_owner_portfolio_v1_src": ["bridge_premise_owner", "bridge_account_premise", "dim_customer", "dim_premise", "dim_service_point", "dim_premise_h3", "dim_account", "fact_customer_billing", "curated_demo_config"],
    "serving_owner_profile_v1_src": ["bridge_premise_owner", "bridge_account_premise", "dim_customer", "dim_service_point", "fact_customer_billing", "curated_demo_config"],
    "serving_premise_profile_v1_src": ["dim_premise", "dim_service_point", "bridge_account_premise", "bridge_premise_owner", "dim_account", "dim_customer", "fact_der_adoption"],
    "serving_profile_changes_v1_src": ["dim_customer_history", "dim_account_history", "dim_customer", "dim_account"],
    "serving_program_reference_v1_src": ["dim_program", "fact_program_enrollment"],
    "serving_recommendations_v1_src": ["dim_account", "account_current_premise", "fact_program_enrollment", "fact_der_adoption", "dim_customer", "dim_premise", "dim_program"],
    "serving_search_index_v1_src": ["bridge_account_premise", "dim_account", "dim_customer", "dim_premise", "dim_service_point", "dim_premise_h3"],
    "serving_service_agreements_v1_src": ["dim_service_agreement", "dim_account", "dim_customer", "dim_rate_schedule"],
    "serving_service_events_v1_src": ["fact_service_event", "dim_premise", "dim_account", "bridge_account_premise"],
    "serving_service_points_v1_src": ["dim_service_point", "dim_premise", "meter_installation"],
    "serving_work_orders_v1_src": ["fact_work_order", "dim_premise", "dim_customer"],
}

for _t in sorted(SERVING_SOURCES, key=lambda t: t != "serving_map_premise_v1_src"):
    if _t not in taggable_tables:
        continue
    _cols = [f.name for f in spark.table(_t).schema.fields]
    _inherited = {}
    for _c in _cols:
        _found = [COLUMN_COMMENTS[_s][_c] for _s in SERVING_SOURCES[_t] if _c in COLUMN_COMMENTS.get(_s, {})]
        if _found:
            _inherited[_c] = _found[0]
    _inherited.update(SERVING_COLUMN_COMMENTS.get(_t, {}))
    COLUMN_COMMENTS[_t] = _inherited

# COMMAND ----------

documented = 0
tables_to_document = []
for table_name, column_comments in COLUMN_COMMENTS.items():
    if table_name not in taggable_tables:
        print(f"Skipping {table_name}: not found in schema.")
        continue
    tables_to_document.append((table_name, column_comments))

with ThreadPoolExecutor(max_workers=8) as pool:
    futures = {
        pool.submit(apply_column_comments, table_name, column_comments): table_name
        for table_name, column_comments in tables_to_document
    }
    for future in as_completed(futures):
        table_name = futures[future]
        result = future.result()
        ok = sum(1 for v in result.values() if v == "ok")
        skip = sum(1 for v in result.values() if "skipped" in v)
        same = sum(1 for v in result.values() if v == "unchanged")
        fail = len(result) - ok - skip - same
        print(f"Applying column comments to {table_name}...")
        for col, status in result.items():
            if status not in ("ok", "unchanged") and "skipped" not in status:
                print(f"    COLUMN FAILED: {col}: {status}")
            elif "skipped" in status:
                print(f"    {col}: {status}")
        print(f"  Applied: {ok}  Unchanged: {same}  Skipped: {skip}  Failed: {fail}")
        documented += 1

print(f"\nDocumented {documented} tables.")
