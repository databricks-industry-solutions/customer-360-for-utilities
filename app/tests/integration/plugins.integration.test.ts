// Each custom plugin's main route, booted in a real AppKit app
// (@databricks/appkit/testing createTestApp: real Express wiring, routing and
// resource validation on an ephemeral port). The plugins call Statement
// Execution with fetch via ./dbx, so only that edge is faked; everything else,
// including the harness's own HTTP calls to the app, goes through real fetch.
import { createTestApp } from "@databricks/appkit/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configPlugin } from "../../server/configPlugin";
import { dataModelPlugin } from "../../server/dataModelPlugin";
import { focusPlugin } from "../../server/focusPlugin";
import { geniePlugin } from "../../server/geniePlugin";
import { metricsPlugin } from "../../server/metricsPlugin";
import { scopedSessionId } from "../../server/routeGuards";

const HOST = "https://test.cloud.databricks.com";
const ENV = {
  DATABRICKS_HOST: HOST,
  DATABRICKS_TOKEN: "test-token",
  DATABRICKS_WAREHOUSE_ID: "wh-test",
  DATABRICKS_GENIE_SPACE_ID: "space-test",
};

type Row = Record<string, string | number | boolean | null>;
type Rule = [RegExp, Row[]];

// Fake Statement Execution: the first rule whose pattern matches the submitted
// SQL answers it; unmatched SQL returns no rows. Every statement is recorded.
let rules: Rule[] = [];
let statements: string[] = [];
let warehouseState = "RUNNING";
let warehouseCalls: string[] = [];
const realFetch = globalThis.fetch;

function statementResponse(rows: Row[]): Response {
  const cols = rows.length ? Object.keys(rows[0]) : ["_"];
  const type = (v: unknown) => (typeof v === "number" ? (Number.isInteger(v) ? "LONG" : "DOUBLE") : typeof v === "boolean" ? "BOOLEAN" : "STRING");
  return Response.json({
    statement_id: "stmt-1",
    status: { state: "SUCCEEDED" },
    manifest: { total_chunk_count: 1, schema: { columns: cols.map((name) => ({ name, type_name: type(rows[0]?.[name]) })) } },
    result: { data_array: rows.map((r) => cols.map((c) => (r[c] == null ? null : String(r[c])))) },
  });
}

beforeEach(() => {
  rules = [];
  statements = [];
  warehouseState = "RUNNING";
  warehouseCalls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(`${HOST}/api/2.0/sql/statements`)) {
      const sql = String(JSON.parse(String(init?.body ?? "{}")).statement ?? "");
      statements.push(sql);
      return statementResponse(rules.find(([re]) => re.test(sql))?.[1] ?? []);
    }
    if (url.startsWith(`${HOST}/api/2.0/sql/warehouses/`)) {
      warehouseCalls.push(url);
      return Response.json({ id: ENV.DATABRICKS_WAREHOUSE_ID, state: warehouseState });
    }
    if (url.startsWith(HOST)) return new Response("unexpected workspace call in test: " + url, { status: 599 });
    return realFetch(input, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("config plugin", () => {
  it.each([["sp", "sp"], ["obo", "obo"], ["OBO", "obo"], ["", "sp"]])(
    "GET /api/config/client reports auth mode %j as %j", async (mode, expected) => {
      await using app = await createTestApp({ plugins: [configPlugin()], env: { ...ENV, DATABRICKS_AUTH_MODE: mode } });
      const res = await app.get("/api/config/client");
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ authMode: expected });
    });
});

describe("config plugin: workspace", () => {
  it("GET /api/config/workspace reports this deployment's ids, without bundle links when none were built", async () => {
    vi.resetModules(); // fresh baked-file cache
    const { configPlugin: fresh } = await import("../../server/configPlugin");
    await using app = await createTestApp({ plugins: [fresh()], env: { ...ENV, DATABRICKS_APP_NAME: "my-app" } });
    const res = await app.get("/api/config/workspace");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      host: HOST, workspaceId: "test-workspace-id", catalog: "test_catalog", schema: "test_schema",
      servingSchema: "test_schema", feedbackSchema: "test_schema",
      warehouseId: "wh-test", genieSpaceId: "space-test", appName: "my-app", baked: null,
    });
  });
});

describe("config plugin: warehouse state", () => {
  it("GET /api/config/warehouse reports the warehouse state, cached briefly", async () => {
    vi.resetModules(); // fresh dbx state-cache
    const { configPlugin: fresh } = await import("../../server/configPlugin");
    warehouseState = "STARTING";
    await using app = await createTestApp({ plugins: [fresh()], env: ENV });
    const res = await app.get("/api/config/warehouse");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ state: "STARTING" });
    expect(warehouseCalls).toEqual([`${HOST}/api/2.0/sql/warehouses/wh-test`]);
    await app.get("/api/config/warehouse");
    expect(warehouseCalls).toHaveLength(1);
  });

  it("returns 502 without leaking an unexpected state", async () => {
    vi.resetModules();
    const { configPlugin: fresh } = await import("../../server/configPlugin");
    warehouseState = "SOMETHING_NEW";
    vi.spyOn(console, "error").mockImplementation(() => {});
    await using app = await createTestApp({ plugins: [fresh()], env: ENV });
    const res = await app.get("/api/config/warehouse");
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("SOMETHING_NEW");
  });
});

describe("data-model plugin", () => {
  it("GET /api/data-model/erd builds tables, columns, PKs and declared FKs", async () => {
    rules = [
      [/information_schema\.tables/, [
        { table_name: "dim_premise", comment: "One row per premise." },
        { table_name: "fact_bill", comment: "One row per bill." },
      ]],
      [/information_schema\.columns/, [
        { table_name: "dim_premise", column_name: "premise_id", ordinal_position: 1, full_data_type: "bigint", is_nullable: "NO", comment: null },
        { table_name: "fact_bill", column_name: "bill_id", ordinal_position: 1, full_data_type: "bigint", is_nullable: "NO", comment: null },
        { table_name: "fact_bill", column_name: "premise_id", ordinal_position: 2, full_data_type: "bigint", is_nullable: "YES", comment: null },
      ]],
      [/PRIMARY KEY/, [{ table_name: "dim_premise", column_name: "premise_id" }, { table_name: "fact_bill", column_name: "bill_id" }]],
      [/FOREIGN KEY/, [{ from_table: "fact_bill", from_column: "premise_id", to_table: "dim_premise", to_column: "premise_id" }]],
    ];
    await using app = await createTestApp({ plugins: [dataModelPlugin()], env: ENV });
    const res = await app.get("/api/data-model/erd");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ catalog: "test_catalog", schema: "test_schema", layer: "curated" });
    const names = body.tables.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["dim_premise", "fact_bill"]);
    expect(JSON.stringify(body)).toContain("dim_premise");
    expect(statements.every((s) => s.includes("test_catalog.information_schema"))).toBe(true);
  });

  it("GET /api/data-model/tables lists the schema's tables with type and comment", async () => {
    rules = [[/information_schema\.tables/, [
      { table_name: "dim_premise", table_type: "MATERIALIZED_VIEW", comment: "One row per premise." },
      { table_name: "metric_usage", table_type: "METRIC_VIEW", comment: null },
    ]]];
    await using app = await createTestApp({ plugins: [dataModelPlugin()], env: ENV });
    const res = await app.get("/api/data-model/tables");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tables: [
      { name: "dim_premise", type: "MATERIALIZED_VIEW", comment: "One row per premise." },
      { name: "metric_usage", type: "METRIC_VIEW", comment: null },
    ] });
    expect(statements[0]).toContain("table_schema = 'test_schema'");
    expect(statements[0]).toContain("left(table_name, 2) <> '__'");
    await app.get("/api/data-model/tables");
    expect(statements).toHaveLength(1); // cached
    await app.get("/api/data-model/tables?refresh=1");
    expect(statements).toHaveLength(2);
  });

  it("rejects an unknown layer", async () => {
    await using app = await createTestApp({ plugins: [dataModelPlugin()], env: ENV });
    const res = await app.get("/api/data-model/erd?layer=nope");
    expect(res.status).toBe(400);
    expect(statements).toEqual([]);
  });
});

describe("metrics plugin", () => {
  it("GET /api/metrics/catalog parses each metric view's YAML", async () => {
    rules = [
      [/information_schema\.tables/, [{ table_name: "metric_complaints", comment: "Complaint metrics." }]],
      [/SHOW CREATE TABLE/, [{
        createtab_stmt:
          "CREATE VIEW test_catalog.test_schema.metric_complaints WITH METRICS LANGUAGE YAML AS $$\n" +
          "source: test_catalog.test_schema.fact_complaint\n" +
          "dimensions:\n  - name: theme\n    expr: complaint_theme\n" +
          "measures:\n  - name: complaints\n    expr: COUNT(1)\n$$",
      }]],
    ];
    await using app = await createTestApp({ plugins: [metricsPlugin()], env: ENV });
    const res = await app.get("/api/metrics/catalog");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.views).toHaveLength(1);
    expect(body.views[0]).toMatchObject({
      name: "metric_complaints",
      source: "test_catalog.test_schema.fact_complaint",
      ucUrl: `${HOST}/explore/data/test_catalog/test_schema/metric_complaints`,
    });
    expect(body.views[0].dimensions.map((d: { name: string }) => d.name)).toEqual(["theme"]);
    expect(body.views[0].measures.map((m: { name: string }) => m.name)).toEqual(["complaints"]);
  });
});

describe("focus plugin", () => {
  it("GET /api/focus/summary is inactive for a session with no cohort", async () => {
    await using app = await createTestApp({ plugins: [focusPlugin()], env: ENV });
    const res = await app.get("/api/focus/summary?sessionId=sess-1", { headers: { "x-forwarded-user": "user-1" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ active: false, cohortCustomers: 0 });
    // The stored session id is scoped to the actor (routeGuards.scopedSessionId).
    const scoped = scopedSessionId({ headers: { "x-forwarded-user": "user-1" } } as any, "sess-1")!;
    expect(statements.some((s) => s.includes("test_catalog.test_schema.app_focus_set") && s.includes(`'${scoped}'`))).toBe(true);
  });

  it.each(["", "x' OR '1'='1", "a;b"])("rejects session id %j without running SQL", async (sid) => {
    await using app = await createTestApp({ plugins: [focusPlugin()], env: ENV });
    const res = await app.get(`/api/focus/summary?sessionId=${encodeURIComponent(sid)}`);
    expect(res.status).toBe(400);
    expect(statements).toEqual([]);
  });
});

describe("genie plugin", () => {
  it("POST /api/genie/cells returns the map cells for the viewport", async () => {
    rules = [[/h3/i, [{ h3_index: "87275926affffff", n_customers: 209, n_residential: 205 }]]];
    await using app = await createTestApp({ plugins: [geniePlugin()], env: ENV });
    const res = await app.post("/api/genie/cells", {
      body: { resolution: 7, south: 41.8, north: 42.2, west: -88.1, east: -87.6, grain: "premise" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ count: 1, cells: [{ h3_index: "87275926affffff", n_customers: 209, n_residential: 205 }] });
    expect(statements).toHaveLength(1);
    // Viewport and grain are bound into the query file as literals; the
    // {{catalog}}/{{schema}} tokens stay (app.yaml substitutes them at boot).
    expect(statements[0]).toContain("'premise' = 'premise'");
    expect(statements[0]).toMatch(/41\.8\b/);
    expect(statements[0]).toMatch(/-87\.6\b/);
  });
});
