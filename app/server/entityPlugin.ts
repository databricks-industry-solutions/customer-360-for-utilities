// Entity lookups served from Lakebase: one
// route per drawer, answering every panel in one payload. Runs as the app SP
// on AppKit's Lakebase pool, SELECT-only on the synced serving schema (grants
// and indexes come from the lakebase_post_sync job task, never from here).
//
// One drawer = one Postgres statement: each panel is a subquery aggregated to
// JSON, so a drawer holds one pooled connection for one round trip instead of
// one per panel.
//
// Values keep the analytics route's shape, which the drawer components were
// written against: every column is a string (numbers and booleans too),
// dates are YYYY-MM-DD, timestamps ISO-8601 UTC with milliseconds, doubles
// as Spark (Java) prints them ("800.0", "1.2E7"), missing values null. Column
// types come from the serving schema's information_schema. Each panel has a
// fixed order (nulls placed as Spark places them) and LIMIT.
//
// Health (GET /api/health) reports the build Lakebase holds (the sync-state
// marker lakebase_post_sync writes after each refresh). The drawers don't
// track builds: during a refresh the synced tables swap one at a time, so for
// a few minutes a drawer can mix the new build with the previous one, and a
// premise new in this build is a 404 until its table swaps. Accepted: builds
// change at most daily and most values don't move between them.
import type { Application, Request, Response } from "express";
import { withTimeout } from "./withTimeout";

export interface LakebaseQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
// FEMA UUID premise numbers, md5 service point numbers: letters/digits/hyphens.
const KEY_RE = /^[A-Za-z0-9-]{1,64}$/;
// Must exceed the pool's worst case so the route never answers 503 while its
// statement still holds a connection: 5 s connect timeout (covers a ~1.2 s
// wake from scale-to-zero) + 2 s statement_timeout (server.ts), plus margin.
export const TIMEOUT_MS = 7_500;

// ─────────────────────────────── panel specs ───────────────────────────────

// A column is emitted under `as` (default: its own name) from serving column
// `name`.
type Col = string | { name: string; as: string };

// Postgres data_type per table and column (information_schema.columns).
export type ColumnTypes = Map<string, Map<string, string>>;

export interface PanelSpec {
  table: string;
  key: string;
  cols: readonly Col[];
  // Postgres ORDER BY over the serving columns (t.<col>), Spark null order.
  // A LIMITed panel ends on a unique key so the cut-off is the warehouse's;
  // a text tie-break is COLLATE "C" (Spark compares strings as bytes).
  order?: string;
  limit?: number;
  // Extra computed output columns, already formatted (`<expr> AS "<name>"`).
  extra?: readonly string[];
  // Optional JOIN clause and WHERE condition replacing `t.<key> = $1`. In
  // both, {s} is the quoted serving schema and {c} the customer resolved
  // from the account in the drawer's statement (customer-scoped panels).
  join?: string;
  where?: string;
  // Other serving tables the join/where read (their visibility gates the route).
  reads?: readonly string[];
}

// The customer drawer's account → customer resolution, a CTE of its statement.
const CUSTOMER_OF_ACCOUNT = "(SELECT customer_number FROM a)";

function fill(sqlText: string, schema: string): string {
  return sqlText.replaceAll("{s}", `"${schema}"`).replaceAll("{c}", CUSTOMER_OF_ACCOUNT);
}

const FLOAT_TYPES = new Set(["double precision", "real"]);

// A double the way Spark (Java's Double.toString) prints it: shortest
// round-trip digits (same as JS), always with a fraction ("800.0"), and
// scientific notation outside [1e-3, 1e7) ("1.2E7", "1.0E-4").
export function javaDouble(x: number): string {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "NaN" : x > 0 ? "Infinity" : "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const a = Math.abs(x);
  if (a >= 1e-3 && a < 1e7) {
    const s = String(x);
    return s.includes(".") ? s : `${s}.0`;
  }
  const [m, e] = x.toExponential().split("e");
  return `${m.includes(".") ? m : `${m}.0`}E${Number(e)}`;
}

// A panel spec that doesn't match the synced table (a column renamed or
// dropped without a new contract version): a deploy bug, not an outage —
// answered 500 and not counted by the circuit breaker.
export class ContractError extends Error {}

// A serving table this role can't see yet (not synced, or not granted): the
// route isn't ready, but the endpoint is up — 503, not counted by the breaker.
export class NotReadyError extends Error {}

// Postgres errors that say the statement doesn't fit the schema (a column the
// panel's join/where text names, which colExpr doesn't type-check), or that a
// table is missing (mid-swap) or not granted — not that the endpoint is down.
const CONTRACT_SQLSTATES = new Set(["42703"]);
const NOT_READY_SQLSTATES = new Set(["42P01", "42501"]);
function sqlstate(e: unknown): string | undefined {
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" ? code : undefined;
}

// One output column as text in the analytics route's format, by its type.
// Doubles are left as JSON numbers here and formatted by javaDouble.
export function colExpr(c: Col, type: string | undefined): string {
  const name = typeof c === "string" ? c : c.name;
  const as = typeof c === "string" ? c : c.as;
  if (!IDENT_RE.test(name) || !IDENT_RE.test(as)) throw new Error(`invalid column ${JSON.stringify(c)}`);
  if (!type) throw new ContractError(`no such serving column ${name}`);
  const col = `t."${name}"`;
  if (type === "timestamp with time zone" || type === "timestamp without time zone") {
    return `to_char(${col}${type === "timestamp with time zone" ? " AT TIME ZONE 'UTC'" : ""}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${as}"`;
  }
  if (FLOAT_TYPES.has(type)) return `${col} AS "${as}"`;
  return `${col}::text AS "${as}"`;
}

// Output names of a spec's double columns.
function floatCols(cols: readonly Col[], tt: Map<string, string>): string[] {
  return cols.filter((c) => FLOAT_TYPES.has(tt.get(typeof c === "string" ? c : c.name) ?? ""))
    .map((c) => (typeof c === "string" ? c : c.as));
}

// Format a row's double columns in place (numbers → Spark strings).
export function formatFloats(row: Record<string, unknown>, cols: readonly string[]): Record<string, unknown> {
  for (const c of cols) {
    const v = row[c];
    if (typeof v === "number") row[c] = javaDouble(v);
  }
  return row;
}

function typesOf(types: ColumnTypes, table: string): Map<string, string> {
  const t = types.get(table);
  if (!t) throw new ContractError(`no such serving table ${table}`);
  return t;
}

// The premise drawer header's columns, in order.
export const PREMISE_HEADER_COLUMNS = [
  "premise_number", "occupancy_class", "primary_occupancy", "building_subtype", "sqft", "year_built",
  "heating_fuel", "envelope_quality", "hvac_system_type", "county", "climate_zone",
  "service_address", "service_city", "service_state", "service_zip",
  "current_account_number", "current_customer_number", "current_customer_class",
  "tenant_since", "previous_customer_until", "previous_customer_count",
  "pv_probability_pct", "pv_likely_flag", "pv_on_record", "pv_on_record_elsewhere",
  "owner_number", "owner_display_name", "owner_basis",
  "customer_current_premises", "customer_current_accounts",
] as const;

// Each panel's output columns, order and limit for one premise.
export const PREMISE_PANELS: Record<string, PanelSpec> = {
  bills: {
    table: "serving_bills_v1", key: "premise_number",
    cols: ["bill_id", "bill_period_start", "bill_period_end", "bill_date", "due_date", "total_kwh",
      "current_charges", "previous_balance", "total_amount_due", "payment_status", "yoy_kwh_change_pct",
      "yoy_bill_change_pct", "bill_shock_pct", "amount_paid", "days_late", "payment_method",
      "lateness_bucket", "peer_avg_kwh", "peer_p75_kwh"],
    order: "t.bill_period_end ASC NULLS FIRST",
  },
  timeline: {
    table: "serving_service_events_v1", key: "premise_number",
    cols: ["service_event_id", "event_type", "event_date", "detail", "account_id", "meter_id",
      "service_agreement_id", { name: "is_premise_current_account", as: "is_current_account" }],
    order: "t.event_date DESC NULLS LAST, t.service_event_id DESC NULLS LAST", limit: 40,
  },
  outages: {
    table: "serving_outage_impacts_v1", key: "premise_number",
    cols: ["impact_id", "outage_id", "affected_start", "affected_end", "minutes_out",
      "priority_restoration_flag", "cause_code", "weather_category", "is_major_event_day",
      "duration_bucket", "circuit_affected_count"],
    order: `t.affected_start DESC NULLS LAST, t.impact_id COLLATE "C" DESC`, limit: 30,
  },
  der: {
    table: "serving_der_devices_v1", key: "premise_number",
    cols: ["device_type", "device_subtype", "system_size_kwh_or_dc", "install_date"],
    order: "t.install_date DESC NULLS LAST",
  },
  // n_in_window counts the window's rows before the LIMIT.
  complaints: {
    table: "serving_complaints_v1", key: "premise_number",
    cols: ["complaint_id", "complaint_date", "channel", "category", "sub_category", "severity",
      "sentiment_label", "resolution_status", "resolution_minutes", "triggering_bill_amount",
      "trailing_12_avg_bill", "bill_shock_pct", "outage_minutes_30d", "verbatim_language",
      "verbatim_text", "driver_bill_id", "driver_outage_id", "premise_attribution_method",
      "filer_account_number", "filer_customer_number", "in_window"],
    extra: [`(COUNT(*) FILTER (WHERE t.in_window) OVER ())::text AS "n_in_window"`],
    order: `t.complaint_date DESC NULLS LAST, t.complaint_id COLLATE "C" DESC`, limit: 30,
  },
  service_points: {
    table: "serving_service_points_v1", key: "premise_number",
    cols: ["service_point_number", "commodity", "phase_code", "nominal_service_voltage",
      "current_meter_number", "meter_installed_date", "installation_status"],
    order: "t.service_point_number ASC NULLS FIRST",
  },
  work_orders: {
    table: "serving_work_orders_v1", key: "premise_number",
    cols: ["work_order_id", "work_type", "status", "priority", "created_at", "scheduled_at",
      "completed_at", "customer_number"],
    order: `t.created_at DESC NULLS LAST, t.work_order_id COLLATE "C" DESC`, limit: 20,
  },
};

// The customer drawer header's columns, in order.
export const CUSTOMER_HEADER_COLUMNS = [
  "account_number", "premise_number", "customer_number", "customer_class", "customer_name", "customer_type",
  "language_preference", "critical_care_flag", "liheap_eligible", "payment_stressed_flag", "payment_late_flag",
  "high_user_flag", "engagement_tier", "digital_adoption_score", "churn_risk_band", "recent_outage_minutes_90d",
  "recent_outage_events_90d", "recent_complaint_count_90d", "avg_monthly_kwh_12mo", "peer_p75_avg_monthly_kwh",
  "peer_building_subtype", "peer_sqft_band", "customer_since_date", "tenant_since", "previous_customer_until",
  "previous_customer_count", "rate_display_name", "autopay_enrolled", "paperless_enrolled", "preferred_channel",
  "account_tenure_band", "account_status", "complaint_risk_pct", "complaint_risk_tier", "complaint_risk_category",
  "complaint_risk_drivers", "complaint_risk_action", "ev_probability_pct", "ev_likely_flag", "ev_on_record",
  "service_address", "service_city", "service_state", "service_zip", "county", "building_subtype", "sqft",
  "year_built", "heating_fuel", "envelope_quality", "current_premises", "current_accounts", "parent_org_name",
] as const;

const TENANCIES = "{s}.serving_customer_tenancies_v1";
// The customer complaint list has the premise list's columns but these.
const PREMISE_ONLY_COMPLAINT_COLS = new Set(["premise_attribution_method", "filer_account_number", "filer_customer_number"]);

// The customer drawer (GET /api/entity/customer/:account_number). Account-
// scoped panels key on account_number ($1); customer-scoped ones on {c}.
export const CUSTOMER_PANELS: Record<string, PanelSpec> = {
  // Peer benchmark from the bill's own premise.
  bills: { ...PREMISE_PANELS.bills, key: "account_number" },
  // Every complaint the customer filed
  complaints: {
    ...PREMISE_PANELS.complaints, key: "filer_customer_number", where: "t.filer_customer_number = {c}",
    cols: PREMISE_PANELS.complaints.cols.filter((c) => !PREMISE_ONLY_COMPLAINT_COLS.has(c as string)),
    limit: 20,
  },
  // Impacts at a premise while the customer held it
  outages: {
    table: "serving_outage_impacts_v1", key: "premise_number", reads: ["serving_customer_tenancies_v1"],
    // EXISTS, not a join: overlapping windows at one premise list an impact once.
    where: `EXISTS (SELECT 1 FROM ${TENANCIES} cp WHERE cp.customer_number = {c}`
      + " AND cp.premise_number = t.premise_number AND t.affected_start >= cp.valid_from"
      + " AND (cp.valid_to IS NULL OR t.affected_start < cp.valid_to))",
    cols: ["impact_id", "outage_id", "affected_start", "affected_end", "minutes_out",
      "priority_restoration_flag", "cause_code", "weather_category", "is_major_event_day",
      "duration_bucket", "circuit_affected_count", "premise_number"],
    order: `t.affected_start DESC NULLS LAST, t.impact_id COLLATE "C" DESC`, limit: 30,
  },
  // Top 5 precomputed with its tie-break.
  recommendations: {
    table: "serving_recommendations_v1", key: "account_number",
    cols: ["program_id", "program_name", "program_type", "customer_segment", "rebate_amount_usd",
      "avg_annual_kwh_saved", "relevance_score"],
    order: "t.rank ASC", limit: 5,
  },
  der_opportunities: {
    table: "serving_der_opportunities_v1", key: "account_number",
    cols: ["device_type", "device_subtype", "system_size_kwh_or_dc", "program_id", "program_name",
      "program_type", "rebate_amount_usd", "avg_annual_kwh_saved"],
    order: "t.rebate_amount_usd DESC NULLS LAST",
  },
  // Events at every premise the customer ever held;
  // is_current_account is null for an account-less event.
  timeline: {
    table: "serving_service_events_v1", key: "premise_number",
    reads: ["serving_customer_tenancies_v1", "serving_premise_profile_v1"],
    join: "LEFT JOIN {s}.serving_premise_profile_v1 p ON p.premise_number = t.premise_number",
    where: `t.premise_number IN (SELECT premise_number FROM ${TENANCIES} WHERE customer_number = {c})`,
    cols: ["service_event_id", "event_type", "event_date", "detail", "account_id", "meter_id", "service_agreement_id"],
    extra: [
      `p."service_address"::text AS "service_address"`,
      `p."service_city"::text AS "service_city"`,
      // NULLs out of the list: Spark answers false for a non-matching account
      // where SQL's IN over a list holding NULL would answer NULL.
      `(t.account_id IN (SELECT account_id FROM ${TENANCIES} WHERE customer_number = {c} AND account_id IS NOT NULL))::text AS "is_current_account"`,
    ],
    order: "t.event_date DESC NULLS LAST, t.service_event_id DESC NULLS LAST", limit: 40,
  },
  active_outage: {
    table: "serving_active_outages_v1", key: "customer_number", where: "t.customer_number = {c}",
    cols: ["active_outage_id", "out_since", "estimated_restoration_at", "minutes_out_so_far",
      "priority_restoration_flag", "cause_code", "weather_category", "crew_status", "n_customers_out"],
    order: "t.out_since ASC NULLS FIRST", limit: 1,
  },
  premises: {
    table: "serving_customer_premises_v1", key: "customer_number", where: "t.customer_number = {c}",
    cols: ["premise_number", "service_address", "service_city", "service_state", "latitude", "longitude"],
    order: "t.service_address ASC NULLS FIRST",
  },
};

// The customer drawer's Accounts & Premises tab
// (GET /api/entity/customer/:account_number/accounts).
export const CUSTOMER_ACCOUNT_PANELS: Record<string, PanelSpec> = {
  accounts_premises: {
    table: "serving_account_premise_links_v1", key: "customer_number", where: "t.customer_number = {c}",
    cols: ["account_number", "account_group", "parent_account_number", "account_status", "rate_display_name",
      "account_premise_link_id", "service_address", "service_city", "service_state", "link_start_date",
      "link_end_date", "is_current", "tenancy_type", "link_termination_reason"],
    order: "t.account_number ASC NULLS FIRST, t.link_start_date ASC NULLS FIRST",
  },
  // Meters at any premise the customer's accounts were linked to
  meters: {
    table: "serving_meter_installations_v1", key: "premise_id", reads: ["serving_account_premise_links_v1"],
    where: "t.premise_id IN (SELECT premise_id FROM {s}.serving_account_premise_links_v1 WHERE customer_number = {c})",
    cols: ["premise_id", "service_address", "meter_number", "installation_date", "removal_date",
      "removal_reason_code", "is_current", "installation_status"],
    order: "t.premise_id ASC NULLS FIRST, t.installation_date ASC NULLS FIRST",
  },
  rates: {
    table: "serving_service_agreements_v1", key: "customer_number", where: "t.customer_number = {c}",
    cols: ["account_number", "agreement_seq", "rate_display_name", "rate_schedule", "effective_date",
      "termination_date", "is_current", "termination_reason"],
    order: "t.account_number ASC NULLS FIRST, t.effective_date ASC NULLS FIRST",
  },
  changes: {
    table: "serving_profile_changes_v1", key: "customer_number", where: "t.customer_number = {c}",
    cols: ["effective_from", "entity", "account_number", "change_label"],
    order: "t.effective_from DESC NULLS LAST",
  },
  locations: {
    table: "serving_customer_locations_v1", key: "customer_number", where: "t.customer_number = {c}",
    cols: ["premise_id", "service_address", "latitude", "longitude"],
    order: "t.service_address ASC NULLS FIRST",
  },
};

export const CUSTOMER_DRAWER: DrawerSpec = {
  name: "customer", param: "account_number", resolveCustomer: true,
  header: { table: "serving_account_profile_v1", cols: CUSTOMER_HEADER_COLUMNS, where: "t.account_number = $1 AND t.has_header" },
  panels: CUSTOMER_PANELS,
};

// The tab's "header" only proves the account exists (404 otherwise).
export const CUSTOMER_ACCOUNTS_DRAWER: DrawerSpec = {
  name: "account", param: "account_number", resolveCustomer: true,
  header: { table: "serving_account_profile_v1", cols: ["account_number"], where: "t.account_number = $1" },
  panels: CUSTOMER_ACCOUNT_PANELS,
};

// The owner drawer header's columns, in order.
export const OWNER_HEADER_COLUMNS = [
  "owner_number", "display_name", "basis", "owns_since", "n_premises", "n_currently_vacant",
  "n_historical_vacancies", "avg_monthly_kwh_portfolio",
] as const;

// The owner drawer (GET /api/entity/owner/:owner_number).
export const OWNER_PANELS: Record<string, PanelSpec> = {
  portfolio: {
    table: "serving_owner_portfolio_v1", key: "owner_number",
    cols: ["premise_number", "service_address", "service_city", "service_state", "building_subtype", "sqft",
      "latitude", "longitude", "tenant_account_number", "tenant_customer_number", "tenancy_type", "tenant_since",
      "avg_monthly_kwh"],
    order: `t.premise_number COLLATE "C" ASC`,
  },
};

export const OWNER_DRAWER: DrawerSpec = {
  name: "owner", param: "owner_number",
  header: { table: "serving_owner_profile_v1", cols: OWNER_HEADER_COLUMNS, where: "t.owner_number = $1" },
  panels: OWNER_PANELS,
};

export const SERVICE_POINT_METERS: PanelSpec = {
  table: "serving_meter_installations_v1", key: "service_point_number",
  cols: ["meter_number", "installation_date", "removal_date", "is_current", "installation_status",
    "removal_reason_code", "manufacturer", "model_number", "communication_protocol", "meter_status"],
  order: `t.installation_date DESC NULLS LAST, t.meter_installation_number COLLATE "C" DESC`, limit: 20,
};

function checkIdent(s: string, what: string): string {
  if (!IDENT_RE.test(s)) throw new Error(`invalid ${what} ${JSON.stringify(s)}`);
  return s;
}

// One panel as a JSON-array subquery, rows in panel order (the row number is
// taken before the text cast, then dropped from each object).
export function panelSql(schema: string, p: PanelSpec, types: ColumnTypes): string {
  checkIdent(schema, "serving schema"); checkIdent(p.table, "table"); checkIdent(p.key, "key");
  const tt = typesOf(types, p.table);
  const cols = [...p.cols.map((c) => colExpr(c, tt.get(typeof c === "string" ? c : c.name))), ...(p.extra ?? [])].join(", ");
  const ord = p.order ?? "1";
  const join = p.join ? ` ${fill(p.join, schema)}` : "";
  const where = p.where ? fill(p.where, schema) : `t.${p.key} = $1`;
  const inner = `SELECT ${fill(cols, schema)}, ROW_NUMBER() OVER (ORDER BY ${ord}) AS _ord FROM "${schema}".${p.table} t${join} WHERE ${where} ORDER BY ${ord}${p.limit ? ` LIMIT ${p.limit}` : ""}`;
  return `(SELECT COALESCE(jsonb_agg(to_jsonb(x) - '_ord' ORDER BY x._ord), '[]'::jsonb) FROM (${inner}) x)`;
}

// A drawer: its header (one row from `header.table` where `header.where`,
// or null = not found) and its panels, all answered by one statement. With
// `resolveCustomer`, the statement first resolves the account ($1) to its
// customer (the {c} of customer-scoped panels).
export interface DrawerSpec {
  name: string;
  // The route's key ($1). Absent = keyless: nothing is bound, so every `where`
  // must be explicit, and a missing header row is "not ready", not 404.
  param?: string;
  header: { table: string; cols: readonly string[]; where: string };
  panels: Record<string, PanelSpec>;
  resolveCustomer?: boolean;
}

export const PREMISE_DRAWER: DrawerSpec = {
  name: "premise", param: "premise_number",
  header: { table: "serving_premise_profile_v1", cols: PREMISE_HEADER_COLUMNS, where: "t.premise_number = $1" },
  panels: PREMISE_PANELS,
};

// The tables a drawer reads, so column types are only cached once all of
// them are visible to this role.
export function drawerTables(d: DrawerSpec): string[] {
  const t = new Set<string>([d.header.table, ...(d.resolveCustomer ? ["serving_account_profile_v1"] : [])]);
  for (const p of Object.values(d.panels)) { t.add(p.table); for (const r of p.reads ?? []) t.add(r); }
  return [...t];
}
export const PREMISE_TABLES = drawerTables(PREMISE_DRAWER);

export function drawerSql(schema: string, d: DrawerSpec, types: ColumnTypes): string {
  checkIdent(schema, "serving schema"); checkIdent(d.header.table, "table");
  const ht = typesOf(types, d.header.table);
  const header = [...d.header.cols, "source_version", "built_at"].map((c) => colExpr(c, ht.get(c))).join(", ");
  const panels = Object.entries(d.panels).map(([k, p]) => `${panelSql(schema, p, types)} AS "${checkIdent(k, "panel")}"`);
  const cte = d.resolveCustomer
    ? `WITH a AS (SELECT customer_number FROM "${schema}".serving_account_profile_v1 WHERE account_number = $1) `
    : "";
  return `${cte}SELECT (SELECT to_jsonb(h) FROM (SELECT ${header} FROM "${schema}".${d.header.table} t WHERE ${d.header.where}) h) AS header, ${panels.join(", ")}`;
}

// The premise drawer in one statement: the header row (or null) + each panel.
export function premiseSql(schema: string, types: ColumnTypes): string {
  return drawerSql(schema, PREMISE_DRAWER, types);
}

export function servicePointMetersSql(schema: string, types: ColumnTypes): string {
  return `SELECT ${panelSql(schema, SERVICE_POINT_METERS, types)} AS meters`;
}

// The serving schema's column types, read once per process (a new contract
// version means a new table, so they don't change under a running app).
// information_schema only lists what this role may see, so a read taken
// before the grants (or before a table synced) is incomplete: it isn't kept
// unless every table in `required` is there, and the next request reads again.
export function columnTypesLoader(db: LakebaseQueryable, schema: string, required: readonly string[]) {
  checkIdent(schema, "serving schema");
  let p: Promise<ColumnTypes> | null = null;
  return (): Promise<ColumnTypes> => {
    p ??= withTimeout(queryWithRetry(db,
      "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = $1", [schema]),
    TIMEOUT_MS, "lakebase").then(({ rows }) => {
      const m: ColumnTypes = new Map();
      for (const r of rows) {
        const t = String(r.table_name);
        if (!m.has(t)) m.set(t, new Map());
        m.get(t)!.set(String(r.column_name), String(r.data_type));
      }
      const missing = required.filter((t) => !m.has(t));
      if (missing.length) throw new NotReadyError(`serving tables not visible (not synced or not granted): ${missing.join(", ")}`);
      return m;
    }).catch((e) => { p = null; throw e; });
    return p;
  };
}

// A statement and the double columns to format in its result, built from the
// column types on first use.
export interface Statement { text: string; floats: Record<string, string[]> }
function lazyStatement(types: () => Promise<ColumnTypes>, build: (t: ColumnTypes) => Statement) {
  let st: Statement | null = null;
  return async () => (st ??= build(await types()));
}

export function drawerStatement(schema: string, d: DrawerSpec, types: ColumnTypes): Statement {
  const floats: Record<string, string[]> = { header: floatCols(d.header.cols, typesOf(types, d.header.table)) };
  for (const [k, p] of Object.entries(d.panels)) floats[k] = floatCols(p.cols, typesOf(types, p.table));
  return { text: drawerSql(schema, d, types), floats };
}

export function premiseStatement(schema: string, types: ColumnTypes): Statement {
  return drawerStatement(schema, PREMISE_DRAWER, types);
}

export function servicePointMetersStatement(schema: string, types: ColumnTypes): Statement {
  return {
    text: servicePointMetersSql(schema, types),
    floats: { meters: floatCols(SERVICE_POINT_METERS.cols, typesOf(types, SERVICE_POINT_METERS.table)) },
  };
}

// ─────────────────────────── resilience helpers ────────────────────────────

// Connection-class failures (a wake from scale-to-zero resets the pool) are
// worth one quick retry inside the route deadline; a query error is not.
export function isConnectionError(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "string" && (/^08/.test(code) || code === "57P01" || code === "57P03" || /^E(CONNRESET|CONNREFUSED|PIPE|TIMEDOUT)$/.test(code))) return true;
  const msg = e instanceof Error ? e.message : String(e);
  return /Connection terminated|connection timeout|timeout exceeded when trying to connect/i.test(msg);
}

export async function queryWithRetry(db: LakebaseQueryable, text: string, params: unknown[], sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {
  try {
    return await db.query(text, params);
  } catch (e) {
    if (!isConnectionError(e)) throw e;
    await sleep(100 + Math.floor(Math.random() * 200));
    return await db.query(text, params);
  }
}

// After `threshold` consecutive failures, fail fast for `openMs` instead of
// queueing every drawer behind a dead endpoint.
export function circuitBreaker(threshold = 5, openMs = 5_000, now = () => Date.now()) {
  let failures = 0;
  let openUntil = 0;
  return {
    allow: () => now() >= openUntil,
    success: () => { failures = 0; },
    failure: () => { if (++failures >= threshold) { openUntil = now() + openMs; failures = 0; } },
  };
}

// ───────────────────────────── serving status ──────────────────────────────

export interface ServingStatus {
  // The build in Lakebase (the sync-state marker); null when unreadable.
  lakebase: { source_version: string | null; built_at: string | null } | null;
}

export interface StatusSources {
  lakebaseVersion(): Promise<{ source_version: string | null; built_at: string | null }>;
}

// A status read never holds a request longer than this.
export const STATUS_TIMEOUT_MS = 3_000;

// A cached read of the Lakebase build (10 s), shared by concurrent callers. A
// failed or slow read is reported as null, never thrown.
export function servingStatus(src: StatusSources, now = () => Date.now()) {
  let lb: { at: number; v: ServingStatus["lakebase"] } | null = null;
  let inflight: Promise<ServingStatus["lakebase"]> | null = null;
  return async (): Promise<ServingStatus> => {
    const t = now();
    if (!lb || t - lb.at > 10_000) {
      const v = await (inflight ??= withTimeout(src.lakebaseVersion(), STATUS_TIMEOUT_MS, "lakebase status")
        .catch(() => null).finally(() => { inflight = null; }));
      lb = { at: t, v };
    }
    return { lakebase: lb.v };
  };
}

// ────────────────────────────────── routes ─────────────────────────────────

type StatusFn = () => Promise<ServingStatus>;

function timing(res: Response, started: number) {
  res.setHeader("Server-Timing", `lakebase;dur=${Date.now() - started}`);
}

function failed(res: Response, breaker: ReturnType<typeof circuitBreaker>, route: string, e: unknown) {
  console.error(`[entity/${route}] error:`, e instanceof Error ? e.message : String(e));
  const code = sqlstate(e);
  if (e instanceof ContractError || (code && CONTRACT_SQLSTATES.has(code))) {
    res.status(500).json({ error: "The details service doesn't match this app version." });
    return;
  }
  if (e instanceof NotReadyError || (code && NOT_READY_SQLSTATES.has(code))) {
    res.status(503).json({ error: "Lakebase unavailable." });
    return;
  }
  // The breaker is shared by every route (it guards the one endpoint), so
  // only failures that say the endpoint is unhealthy count toward it.
  breaker.failure();
  res.status(503).json({ error: "Lakebase unavailable." });
}

export function drawerHandler(d: DrawerSpec, db: LakebaseQueryable, schema: string, types: () => Promise<ColumnTypes>, breaker = circuitBreaker()) {
  checkIdent(schema, "serving schema");
  const param = d.param;
  if (!param) {
    const ps = Object.values(d.panels);
    const wheres = [d.header.where, ...ps.map((p) => p.where)];
    const sqlBits = [...wheres, ...ps.flatMap((p) => [p.join, p.order, ...(p.extra ?? [])])].filter(Boolean).join(" ");
    if (d.resolveCustomer || wheres.some((w) => !w) || /\$1|\{c\}/.test(sqlBits)) {
      throw new Error(`keyless drawer ${d.name}: every where must be explicit and nothing may bind $1`);
    }
  }
  const statement = lazyStatement(types, (t) => drawerStatement(schema, d, t));
  const label = d.name.charAt(0).toUpperCase() + d.name.slice(1);
  return async (req: Request, res: Response) => {
    const key = param ? String(req.params[param] ?? "") : null;
    if (param && !KEY_RE.test(key!)) { res.status(400).json({ error: `Invalid ${param}.` }); return; }
    if (!breaker.allow()) { res.status(503).json({ error: "Lakebase unavailable." }); return; }
    const started = Date.now();
    let row: Record<string, unknown>;
    let st: Statement;
    try {
      st = await statement();
      const { rows } = await withTimeout(queryWithRetry(db, st.text, key == null ? [] : [key]), TIMEOUT_MS, "lakebase");
      row = rows[0] ?? {};
      breaker.success();
    } catch (e) {
      failed(res, breaker, d.name, e);
      return;
    }
    timing(res, started);
    const header = row.header as Record<string, unknown> | null;
    if (!header) {
      // A keyless drawer's header row always exists once synced; without it
      // the answer is incomplete, not "not found".
      if (key == null) {
        console.error(`[entity/${d.name}] no row in ${d.header.table} (not synced, or the source is empty)`);
        res.status(503).json({ error: "Lakebase unavailable." });
        return;
      }
      res.status(404).json({ error: `${label} not found.` });
      return;
    }
    const { source_version, built_at, ...rest } = header;
    const body: Record<string, unknown> = { source_version, built_at, header: formatFloats(rest, st.floats.header) };
    for (const k of Object.keys(d.panels)) {
      body[k] = ((row[k] ?? []) as Record<string, unknown>[]).map((r) => formatFloats(r, st.floats[k]));
    }
    res.json(body);
  };
}

export function premiseHandler(db: LakebaseQueryable, schema: string, types: () => Promise<ColumnTypes>, breaker = circuitBreaker()) {
  return drawerHandler(PREMISE_DRAWER, db, schema, types, breaker);
}

export function servicePointMetersHandler(db: LakebaseQueryable, schema: string, types: () => Promise<ColumnTypes>, breaker = circuitBreaker()) {
  checkIdent(schema, "serving schema");
  const statement = lazyStatement(types, (t) => servicePointMetersStatement(schema, t));
  return async (req: Request, res: Response) => {
    const key = String(req.params.service_point_number ?? "");
    if (!KEY_RE.test(key)) { res.status(400).json({ error: "Invalid service_point_number." }); return; }
    if (!breaker.allow()) { res.status(503).json({ error: "Lakebase unavailable." }); return; }
    const started = Date.now();
    try {
      const st = await statement();
      const { rows } = await withTimeout(queryWithRetry(db, st.text, [key]), TIMEOUT_MS, "lakebase");
      breaker.success();
      timing(res, started);
      res.json({ meters: ((rows[0]?.meters ?? []) as Record<string, unknown>[]).map((r) => formatFloats(r, st.floats.meters)) });
    } catch (e) {
      failed(res, breaker, "service-point", e);
    }
  };
}

// ──────────────────────────────── reference ────────────────────────────────

// GET /api/reference: the demo config's one row as the header, and the
// active programs, in one statement.
export const REFERENCE: DrawerSpec = {
  name: "reference",
  header: {
    table: "serving_demo_config_v1",
    // The table also carries the other two windows.
    cols: ["as_of_date", "history_months"],
    where: "t.config_key = 'current'",
  },
  panels: {
    programs: {
      table: "serving_program_reference_v1", key: "program_id",
      cols: ["program_id", "program_name", "program_type", "customer_segment", "rebate_amount_usd",
        "avg_annual_kwh_saved", "n_enrolled"],
      where: "t.program_status = 'Active'",
      order: `t.n_enrolled DESC, t.program_id COLLATE "C" ASC`,
    },
  },
};

// ───────────────────────────────── search ─────────────────────────────────

// Search result columns, in order (plus a constant archetype).
export const SEARCH_COLUMNS = [
  "account_number", "customer_number", "customer_class", "customer_name", "service_address", "service_city",
  "county", "engagement_tier", "payment_stressed_flag", "high_user_flag", "churn_risk_band",
  "recent_complaint_count_90d", "recent_outage_minutes_90d", "portfolio_premise_count", "latitude", "longitude",
] as const;
export const SEARCH_TABLE = "serving_search_index_v1";
export const SEARCH_LIMIT = 100;
export const SEARCH_MIN = 2;
const SEARCH_MAX = 100;

// A term for LIKE: lower-cased, with LIKE's own characters escaped. Postgres
// lower() and Spark LOWER() agree on ASCII.
export function likeEscape(term: string): string {
  return term.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
}

// The search statement: $1 the lower-cased term, $2 its prefix pattern, $3
// its substring pattern. The WHERE is the trigram-indexed search_text (a
// substring of any one field); an account number ranks only when it matches
// exactly or as a prefix.
export function searchSql(schema: string, types: ColumnTypes): string {
  checkIdent(schema, "serving schema");
  const tt = typesOf(types, SEARCH_TABLE);
  const cols = SEARCH_COLUMNS.map((c) => colExpr(c, tt.get(c))).join(", ");
  const like = (col: string, p: string) => `lower(s.${col}) LIKE ${p} ESCAPE '\\'`;
  const rank = "CASE"
    + " WHEN lower(s.account_number) = $1 THEN 0"
    + ` WHEN ${like("account_number", "$2")} THEN 1`
    + " WHEN lower(s.customer_name) = $1 THEN 1"
    + ` WHEN ${like("service_address", "$2")} THEN 2`
    + ` WHEN ${like("customer_name", "$2")} THEN 2`
    + ` WHEN ${like("service_city", "$2")} THEN 3`
    + ` WHEN ${like("service_address", "$3")} THEN 4`
    + ` WHEN ${like("customer_name", "$3")} THEN 4`
    + ` WHEN ${like("service_city", "$3")} THEN 5`
    + " ELSE 99 END";
  return `SELECT ${cols}, 'search-result' AS "archetype" FROM (SELECT s.*, ${rank} AS _rank`
    + ` FROM "${schema}".${SEARCH_TABLE} s WHERE s.search_text LIKE $3 ESCAPE '\\') t`
    + ` WHERE t._rank < 99 ORDER BY t._rank, COALESCE(t.account_number, t.customer_number) COLLATE "C" LIMIT ${SEARCH_LIMIT}`;
}

export function searchHandler(db: LakebaseQueryable, schema: string, types: () => Promise<ColumnTypes>, breaker = circuitBreaker()) {
  checkIdent(schema, "serving schema");
  const statement = lazyStatement(types, (t) => ({ text: searchSql(schema, t), floats: { results: floatCols(SEARCH_COLUMNS, typesOf(t, SEARCH_TABLE)) } }));
  return async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    // The separator in search_text is a control character, so none are allowed.
    if (q.length < SEARCH_MIN || q.length > SEARCH_MAX || /[\u0000-\u001f\u007f]/.test(q)) {
      res.status(400).json({ error: `Search terms are ${SEARCH_MIN}–${SEARCH_MAX} characters.` });
      return;
    }
    if (!breaker.allow()) { res.status(503).json({ error: "Lakebase unavailable." }); return; }
    const started = Date.now();
    try {
      const st = await statement();
      const term = likeEscape(q);
      const { rows } = await withTimeout(queryWithRetry(db, st.text, [q.toLowerCase(), `${term}%`, `%${term}%`]), TIMEOUT_MS, "lakebase");
      breaker.success();
      timing(res, started);
      res.json({ results: rows.map((r) => formatFloats(r, st.floats.results)) });
    } catch (e) {
      failed(res, breaker, "search", e);
    }
  };
}

export function healthHandler(status: StatusFn) {
  return async (_req: Request, res: Response) => {
    const s = await status();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: Boolean(s.lakebase), ...s });
  };
}

// Lakebase's build = the one lakebase_post_sync recorded after the last sync
// (lakebase_sync_state, one row). The sync swaps tables one at a time, so no
// single table's build says the refresh is done. Without the marker (a target
// whose post-sync predates it) the build is unknown until lakebase_refresh
// runs.
export const SYNC_STATE_TABLE = "lakebase_sync_state";

export function statusSql(schema: string): string {
  checkIdent(schema, "serving schema");
  return `SELECT t.source_version, ${colExpr("built_at", "timestamp with time zone")} FROM "${schema}".${SYNC_STATE_TABLE} t LIMIT 1`;
}

export function lakebaseStatusSources(db: LakebaseQueryable, schema: string): StatusSources {
  const text = statusSql(schema);
  const probe = `SELECT 1 FROM "${schema}".${checkIdent(PREMISE_DRAWER.header.table, "table")} LIMIT 1`;
  let missing = false; // log each change once
  return {
    async lakebaseVersion() {
      // Missing (42P01) or empty = no confirmed build yet: the endpoint is
      // fine, the refresh state unknown. Any other error, not granted (42501)
      // included, throws: health reports Lakebase not ok, as for any table the
      // app can't read.
      let row: Record<string, unknown> | undefined;
      try {
        row = (await withTimeout(queryWithRetry(db, text, []), TIMEOUT_MS, "lakebase")).rows[0];
      } catch (e) {
        if (sqlstate(e) !== "42P01") throw e;
        // No marker: still say whether the serving tables can be read (a
        // wrong schema is 42P01 too), so health isn't ok when nothing is.
        await withTimeout(queryWithRetry(db, probe, []), TIMEOUT_MS, "lakebase");
      }
      if (row && missing) console.log(`[entity/status] ${SYNC_STATE_TABLE} readable again`);
      if (!row && !missing) console.error(`[entity/status] no row in ${SYNC_STATE_TABLE}: build unknown until lakebase_refresh runs`);
      missing = !row;
      return { source_version: (row?.source_version as string) ?? null, built_at: (row?.built_at as string) ?? null };
    },
  };
}

// Returns the serving-status reader (shared with the map territory, so both
// follow the same sync marker), or null when the routes are off.
export function registerEntityRoutes(appkit: { lakebase: LakebaseQueryable; server: { extend(fn: (app: Application) => void): void } }): (() => Promise<ServingStatus>) | null {
  const schema = process.env.LAKEBASE_SERVING_SCHEMA ?? "";
  let premise: ReturnType<typeof drawerHandler>;
  let customer: ReturnType<typeof drawerHandler>;
  let accounts: ReturnType<typeof drawerHandler>;
  let owner: ReturnType<typeof drawerHandler>;
  let meters: ReturnType<typeof servicePointMetersHandler>;
  let search: ReturnType<typeof searchHandler>;
  let reference: ReturnType<typeof drawerHandler>;
  let status: StatusFn;
  try {
    status = servingStatus(lakebaseStatusSources(appkit.lakebase, schema));
    // One breaker for the endpoint; one loader per route, so a table one route
    // doesn't read can't take it down.
    const breaker = circuitBreaker();
    const drawer = (d: DrawerSpec) =>
      drawerHandler(d, appkit.lakebase, schema, columnTypesLoader(appkit.lakebase, schema, drawerTables(d)), breaker);
    premise = drawer(PREMISE_DRAWER);
    customer = drawer(CUSTOMER_DRAWER);
    accounts = drawer(CUSTOMER_ACCOUNTS_DRAWER);
    owner = drawer(OWNER_DRAWER);
    meters = servicePointMetersHandler(appkit.lakebase, schema,
      columnTypesLoader(appkit.lakebase, schema, [SERVICE_POINT_METERS.table]), breaker);
    search = searchHandler(appkit.lakebase, schema, columnTypesLoader(appkit.lakebase, schema, [SEARCH_TABLE]), breaker);
    reference = drawer(REFERENCE);
  } catch (e) {
    // A bad schema name disables the routes; it must not stop the app booting.
    console.error(`[entity] routes NOT registered: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  appkit.server.extend((app) => {
    app.get("/api/entity/premise/:premise_number", premise);
    app.get("/api/entity/customer/:account_number", customer);
    app.get("/api/entity/customer/:account_number/accounts", accounts);
    app.get("/api/entity/owner/:owner_number", owner);
    app.get("/api/entity/service-point/:service_point_number/meters", meters);
    app.get("/api/search", search);
    app.get("/api/reference", reference);
    app.get("/api/health", healthHandler(status));
  });
  console.log(`[entity] routes on, serving schema "${schema}"`);
  return status;
}
