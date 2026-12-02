// The tables a cohort query (an Ask the Map answer, or a saved group's recipe)
// may read: exactly the Genie space's curated objects (CURATED in
// app/setup/01_create_genie_space.py, kept in step by
// tests/unit/curatedTables.test.ts) plus the per-session focus carrier. Raw,
// ML-feature, serving and app tables in the same schema are out of bounds.
export const CURATED_TABLES: ReadonlySet<string> = new Set([
  // customers, premises, ownership
  "dim_customer", "dim_account", "dim_premise", "dim_premise_h3",
  "bridge_account_premise", "bridge_customer_account", "bridge_customer_hierarchy",
  "bridge_premise_owner", "dim_service_point", "dim_service_agreement",
  "dim_rate_schedule", "fact_service_event", "fact_assistance_enrollment",
  // usage, billing, DER, programs
  "fact_meter_readings_monthly", "fact_customer_hourly_load_profile",
  "peer_monthly_usage_benchmark", "fact_customer_billing", "fact_payment_history",
  "fact_der_adoption", "ml_pv_detection_predictions", "ml_ev_detection_predictions",
  "fact_program_enrollment", "dim_program",
  // customer experience
  "fact_customer_complaints", "ml_complaint_risk_scores", "fact_csr_interactions",
  "fact_survey_responses", "fact_survey_invitations", "fact_digital_engagement",
  "fact_social_mentions", "ref_cx_targets",
  // outages and field operations
  "fact_outage_events", "fact_outage_customer_impact", "fact_active_outage_event",
  "fact_active_outage_customer_impact", "fact_work_order", "dim_meter",
  "meter_installation",
  // the dataset's "today"
  "curated_demo_config",
  // metric views
  "metric_usage", "metric_complaints", "metric_reliability", "metric_nps",
  "metric_csat", "metric_fcr", "metric_dsm_uptake", "metric_relationships",
  "metric_customer_base",
  // the per-session focus cohort carrier
  "app_focus_set",
]);
