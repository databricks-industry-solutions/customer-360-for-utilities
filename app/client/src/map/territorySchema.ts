// The territory's tables and columns:
// one place for the names the server encodes and the browser reads.

// Tables in the payload.
export const T_PREMISE = "premise";          // one row per occupied premise, spatially sorted
export const T_SHARED = "shared_customer";   // premises of customers with more than one in the territory
export const T_THEME = "theme";              // premise × complaint theme
export const T_PROGRAM = "program";          // premise × program
export const T_OUTAGE = "outage";            // still-out impact (live-outage dots)
export const H3_RES = [5, 6, 7, 8, 9] as const;
export const h3Table = (res: number) => `h3_${res}`; // column "cell" (u64), code k = row k-1

// premise: category codes (1-based into dicts[name], 0 = null).
export const PREMISE_CATEGORIES = [
  "customer_class", "usage_band", "engagement_tier", "churn_risk_band", "risk_tier", "top_category",
] as const;

// premise.flags bits. A NULL boolean is false, as the SQL's CASE WHEN treats it.
export const PREMISE_FLAGS = [
  "payment_stressed_flag", "high_user_flag", "critical_care_flag", "liheap_eligible",
  "enrolled_any", "is_currently_out",
] as const;

// premise: integer columns (null bitmap when any is null).
export const PREMISE_INTS = [
  "recent_complaint_count_90d", "recent_outage_minutes_90d", "digital_adoption_score",
  "complaints_customer_90d", "complaints_premise_90d", "complaints_unmapped_90d",
  "outage_minutes_premise_90d", "attention_score",
] as const;

// premise: other columns. lat/lon are quantized over the bbox; h3_res5..9 are
// codes into h3_<res>; p_complaint_30d is f32 (the source is FLOAT), NaN = null.
export const PREMISE_LAT = "lat";
export const PREMISE_LON = "lon";
export const PREMISE_P_COMPLAINT = "p_complaint_30d";
export const PREMISE_FLAGS_COL = "flags";
export const h3Col = (res: number) => `h3_res${res}`;

// shared_customer: row (premise row), customer (0-based index among shared customers).
// theme: row, theme (code into dicts.theme), complaints_customer, complaints_premise, complaints_unmapped.
// program: row, program (code into dicts.program), flags (PROGRAM_FLAGS).
export const PROGRAM_FLAGS = ["customer_enrolled", "premise_enrolled", "has_der"] as const;
// outage: row, customer_class (code into dicts.customer_class), flags (OUTAGE_FLAGS),
// out_since / estimated_restoration_at (f64 epoch ms, NaN = null), minutes_out_so_far,
// active_outage_id, cause_code, weather_category, crew_status (codes).
export const OUTAGE_FLAGS = ["critical_care_flag", "priority_restoration_flag"] as const;
export const OUTAGE_CODES = ["active_outage_id", "cause_code", "weather_category", "crew_status"] as const;
