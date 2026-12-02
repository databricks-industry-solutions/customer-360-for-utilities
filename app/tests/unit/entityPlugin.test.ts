// Entity routes (server/entityPlugin.ts): the one-statement SQL, key
// validation, 404 / 503 / timeout paths, the connection retry, the
// circuit breaker and the serving-status cache. The Lakebase pool is faked.
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import {
  CUSTOMER_ACCOUNTS_DRAWER, CUSTOMER_DRAWER, CUSTOMER_HEADER_COLUMNS, OWNER_DRAWER, OWNER_HEADER_COLUMNS, OWNER_PANELS,
  PREMISE_HEADER_COLUMNS, PREMISE_PANELS,
  SERVICE_POINT_METERS, drawerHandler, drawerSql, drawerTables, TIMEOUT_MS, circuitBreaker, colExpr, columnTypesLoader,
  healthHandler, isConnectionError, javaDouble, panelSql, premiseHandler, premiseSql,
  queryWithRetry, servicePointMetersHandler, servingStatus, type ColumnTypes,
  SEARCH_COLUMNS, SEARCH_TABLE, likeEscape, searchHandler, searchSql, REFERENCE, lakebaseStatusSources, statusSql, SYNC_STATE_TABLE,
} from "../../server/entityPlugin";

function res() {
  const r = { statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string> };
  const out = {
    status(c: number) { r.statusCode = c; return out; },
    json(b: unknown) { r.body = b; return out; },
    setHeader(k: string, v: string) { r.headers[k] = v; },
  };
  return { r, out: out as unknown as Response };
}
const req = (params: Record<string, string>) => ({ params }) as unknown as Request;

// Every column the specs read, typed text unless listed.
const SPECIAL: Record<string, string> = {
  affected_start: "timestamp with time zone", created_at: "timestamp with time zone", built_at: "timestamp with time zone",
  total_kwh: "double precision", pv_probability_pct: "real", service_event_id: "bigint",
  avg_monthly_kwh_portfolio: "double precision", latitude: "double precision", n_premises: "bigint",
  as_of_date: "date", rebate_amount_usd: "double precision",
};
function allTypes(): ColumnTypes {
  const m: ColumnTypes = new Map();
  const add = (table: string, cols: string[]) => {
    const t = m.get(table) ?? new Map<string, string>();
    for (const c of cols) t.set(c, SPECIAL[c] ?? "text");
    m.set(table, t);
  };
  add("serving_premise_profile_v1", [...PREMISE_HEADER_COLUMNS, "source_version", "built_at"]);
  add("serving_account_profile_v1", [...CUSTOMER_HEADER_COLUMNS, "has_header", "source_version", "built_at"]);
  add("serving_owner_profile_v1", [...OWNER_HEADER_COLUMNS, "source_version", "built_at"]);
  add(SEARCH_TABLE, [...SEARCH_COLUMNS, "search_key", "search_text"]);
  add(REFERENCE.header.table, [...REFERENCE.header.cols, "config_key", "complaint_window_days", "billing_lookback_months", "source_version", "built_at"]);
  for (const p of [...Object.values(PREMISE_PANELS), SERVICE_POINT_METERS,
    ...Object.values(CUSTOMER_DRAWER.panels), ...Object.values(CUSTOMER_ACCOUNTS_DRAWER.panels), ...Object.values(OWNER_PANELS),
    ...Object.values(REFERENCE.panels)]) {
    add(p.table, [p.key, "in_window", ...p.cols.map((c) => (typeof c === "string" ? c : c.name))]);
  }
  return m;
}
const types = async () => allTypes();

describe("SQL", () => {
  it("formats by type: text, ISO UTC timestamps, Spark-style doubles; renames", () => {
    expect(colExpr("sqft", "integer")).toBe('t."sqft"::text AS "sqft"');
    expect(colExpr("created_at", "timestamp with time zone"))
      .toBe(`to_char(t."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "created_at"`);
    // Doubles stay JSON numbers in SQL; javaDouble formats them.
    expect(colExpr("total_kwh", "double precision")).toBe('t."total_kwh" AS "total_kwh"');
    expect(colExpr({ name: "is_premise_current_account", as: "is_current_account" }, "boolean"))
      .toBe('t."is_premise_current_account"::text AS "is_current_account"');
    expect(() => colExpr('x"; DROP', "text")).toThrow(/invalid column/);
    expect(() => colExpr("gone", undefined)).toThrow(/no such serving column/);
  });

  it("a panel binds the key, keeps its order and limit, and drops the ordinal", () => {
    const s = panelSql("customer_360_serving", PREMISE_PANELS.timeline, allTypes());
    expect(s).toContain('FROM "customer_360_serving".serving_service_events_v1 t WHERE t.premise_number = $1');
    expect(s).toContain("ORDER BY t.event_date DESC NULLS LAST, t.service_event_id DESC NULLS LAST LIMIT 40");
    expect(s).toContain("jsonb_agg(to_jsonb(x) - '_ord' ORDER BY x._ord)");
    expect(s).toContain("'[]'::jsonb");
  });

  it("the premise statement has the header and every panel, one parameter", () => {
    const s = premiseSql("customer_360_serving", allTypes());
    for (const c of PREMISE_HEADER_COLUMNS) expect(s).toContain(`AS "${c}"`);
    for (const k of Object.keys(PREMISE_PANELS)) expect(s).toContain(`AS "${k}"`);
    expect(s).toContain("serving_premise_profile_v1 t WHERE t.premise_number = $1");
    expect(s.match(/\$\d/g)?.every((m) => m === "$1")).toBe(true);
    // Complaints count the window before the LIMIT.
    expect(s).toContain(`(COUNT(*) FILTER (WHERE t.in_window) OVER ())::text AS "n_in_window"`);
  });

  it.each(["", "Customer_360", 'x"; DROP', "a-b"])("rejects schema %j", (s) => {
    expect(() => premiseSql(s, allTypes())).toThrow(/invalid serving schema/);
  });
});

describe("javaDouble", () => {
  it.each([
    [0, "0.0"], [800, "800.0"], [-3, "-3.0"], [1465.15, "1465.15"], [0.1, "0.1"], [0.001, "0.001"],
    [9999999, "9999999.0"], [1e7, "1.0E7"], [12000000, "1.2E7"], [123456789.5, "1.234567895E8"],
    [0.0001, "1.0E-4"], [-0.00025, "-2.5E-4"], [87.3, "87.3"],
  ])("%s → %s (Java Double.toString)", (x, want) => expect(javaDouble(x)).toBe(want));
});

describe("customer drawers", () => {
  it.each([CUSTOMER_DRAWER, CUSTOMER_ACCOUNTS_DRAWER])("$name: resolves the account once, fills every placeholder, one parameter", (d) => {
    const s = drawerSql("customer_360_serving", d, allTypes());
    expect(s.startsWith('WITH a AS (SELECT customer_number FROM "customer_360_serving".serving_account_profile_v1 WHERE account_number = $1) ')).toBe(true);
    expect(s).not.toMatch(/\{[sc]\}/);
    expect(s.match(/\$\d/g)?.every((m) => m === "$1")).toBe(true);
    for (const k of Object.keys(d.panels)) expect(s).toContain(`AS "${k}"`);
  });

  it("the header needs has_header; customer panels read the resolved customer", () => {
    const s = drawerSql("s", CUSTOMER_DRAWER, allTypes());
    expect(s).toContain("serving_account_profile_v1 t WHERE t.account_number = $1 AND t.has_header");
    expect(s).toContain("t.filer_customer_number = (SELECT customer_number FROM a)");
    // EXISTS: overlapping tenancy windows don't list an outage twice.
    expect(s).toContain('WHERE EXISTS (SELECT 1 FROM "s".serving_customer_tenancies_v1 cp WHERE cp.customer_number = (SELECT customer_number FROM a) AND cp.premise_number = t.premise_number');
    expect(s).toContain('(t.account_id IN (SELECT account_id FROM "s".serving_customer_tenancies_v1 WHERE customer_number = (SELECT customer_number FROM a) AND account_id IS NOT NULL))::text AS "is_current_account"');
  });

  it("drawerTables includes joined tables and the resolver", () => {
    expect(drawerTables(CUSTOMER_DRAWER)).toEqual(expect.arrayContaining([
      "serving_account_profile_v1", "serving_customer_tenancies_v1", "serving_premise_profile_v1", "serving_bills_v1",
    ]));
  });

  it("404 says what wasn't found", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ header: null }] });
    const { r, out } = res();
    await drawerHandler(CUSTOMER_DRAWER, { query }, "s", types)(req({ account_number: "a1" }), out);
    expect(r.statusCode).toBe(404);
    expect(r.body).toEqual({ error: "Customer not found." });
  });
});

describe("owner drawer", () => {
  it("header and roster by owner_number, roster in byte order, one parameter", () => {
    const s = drawerSql("s", OWNER_DRAWER, allTypes());
    expect(s).toContain('serving_owner_profile_v1 t WHERE t.owner_number = $1');
    expect(s).toContain('FROM "s".serving_owner_portfolio_v1 t WHERE t.owner_number = $1 ORDER BY t.premise_number COLLATE "C" ASC');
    expect(s).not.toContain("WITH a AS");
    expect(s.match(/\$\d/g)?.every((m) => m === "$1")).toBe(true);
    expect(drawerTables(OWNER_DRAWER)).toEqual(["serving_owner_profile_v1", "serving_owner_portfolio_v1"]);
  });

  it("formats doubles like Spark; 404s an unknown owner", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{
      header: { owner_number: "o1", n_premises: "3", avg_monthly_kwh_portfolio: 812.5, source_version: "1", built_at: "t" },
      portfolio: [{ premise_number: "p1", latitude: 41.98, avg_monthly_kwh: null }],
    }] });
    const a = res();
    await drawerHandler(OWNER_DRAWER, { query }, "s", types)(req({ owner_number: "o1" }), a.out);
    expect(a.r.body).toMatchObject({ header: { n_premises: "3", avg_monthly_kwh_portfolio: "812.5" }, portfolio: [{ latitude: "41.98", avg_monthly_kwh: null }] });
    const b = res();
    await drawerHandler(OWNER_DRAWER, { query: vi.fn().mockResolvedValue({ rows: [{ header: null }] }) }, "s", types)(req({ owner_number: "o2" }), b.out);
    expect(b.r.statusCode).toBe(404);
    expect(b.r.body).toEqual({ error: "Owner not found." });
  });
});

describe("search", () => {
  const sreq = (q: unknown) => ({ params: {}, query: { q } }) as unknown as Request;

  it("escapes LIKE's characters and lower-cases", () => {
    expect(likeEscape("50%_Main\\St")).toBe("50\\%\\_main\\\\st");
  });

  it("filters on the indexed search_text, ranks exact and prefix matches first, byte-order tie-break", () => {
    const s = searchSql("s", allTypes());
    expect(s).toContain(`FROM "s".serving_search_index_v1 s WHERE s.search_text LIKE $3 ESCAPE '\\'`);
    expect(s).toContain("WHEN lower(s.account_number) = $1 THEN 0 WHEN lower(s.account_number) LIKE $2 ESCAPE");
    expect(s).toContain("WHEN lower(s.service_city) LIKE $3 ESCAPE '\\' THEN 5 ELSE 99 END AS _rank");
    expect(s).toContain(`WHERE t._rank < 99 ORDER BY t._rank, COALESCE(t.account_number, t.customer_number) COLLATE "C" LIMIT 100`);
    for (const c of SEARCH_COLUMNS) expect(s).toContain(`AS "${c}"`);
  });

  it("binds the trimmed term three ways and formats doubles", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ account_number: "a1", latitude: 41.98, high_user_flag: "true" }] });
    const { r, out } = res();
    await searchHandler({ query }, "s", types)(sreq("  Main_St "), out);
    expect(query.mock.calls[0][1]).toEqual(["main_st", "main\\_st%", "%main\\_st%"]);
    expect(r.body).toEqual({ results: [{ account_number: "a1", latitude: "41.98", high_user_flag: "true" }] });
    expect(r.headers["Server-Timing"]).toMatch(/^lakebase;dur=\d+$/);
  });

  it.each([undefined, "a", " a ", "x".repeat(101), "ab\u001fcd", ["ab", "cd"]])("400s %j without querying", async (q) => {
    const query = vi.fn();
    const { r, out } = res();
    await searchHandler({ query }, "s", types)(sreq(q), out);
    expect(r.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("reference", () => {
  it("reads the config row and the active programs, most enrolled first, with no parameter", () => {
    const sql = drawerSql("s", REFERENCE, allTypes());
    expect(sql).toContain(`FROM "s".serving_demo_config_v1 t WHERE t.config_key = 'current'`);
    expect(sql).toContain(`t."as_of_date"::text`);
    expect(sql).toContain(`WHERE t.program_status = 'Active' ORDER BY t.n_enrolled DESC, t.program_id COLLATE "C" ASC`);
    expect(sql).not.toContain("$1");
    expect(drawerTables(REFERENCE).sort()).toEqual(["serving_demo_config_v1", "serving_program_reference_v1"]);
  });

  const ref = () => ({ params: {} }) as unknown as Request;

  it("binds nothing and returns the config as the header, doubles formatted", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{
      header: { as_of_date: "2018-12-31", history_months: "24", source_version: "7", built_at: "t" },
      programs: [{ program_id: "PRG-A", rebate_amount_usd: 75 }],
    }] });
    const { r, out } = res();
    await drawerHandler(REFERENCE, { query }, "s", types)(ref(), out);
    expect(query).toHaveBeenCalledWith(expect.any(String), []);
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({
      source_version: "7", built_at: "t",
      header: { as_of_date: "2018-12-31", history_months: "24" },
      programs: [{ program_id: "PRG-A", rebate_amount_usd: "75.0" }],
    });
    expect(r.headers["Server-Timing"]).toMatch(/^lakebase;dur=\d+$/);
  });

  it("answers a missing config row 503, never 404, without tripping the breaker", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ header: null, programs: [] }] });
    const breaker = circuitBreaker(1);
    const a = res();
    await drawerHandler(REFERENCE, { query }, "s", types, breaker)(ref(), a.out);
    expect(a.r.statusCode).toBe(503);
    expect(breaker.allow()).toBe(true);
  });

  it("refuses a keyless spec with an implicit or bound where", () => {
    const noWhere = { ...REFERENCE, panels: { p: { ...REFERENCE.panels.programs, where: undefined } } };
    expect(() => drawerHandler(noWhere, { query: vi.fn() }, "s", types)).toThrow(/keyless/);
    const bound = { ...REFERENCE, header: { ...REFERENCE.header, where: "t.config_key = $1" } };
    expect(() => drawerHandler(bound, { query: vi.fn() }, "s", types)).toThrow(/keyless/);
    expect(() => drawerHandler({ ...REFERENCE, resolveCustomer: true }, { query: vi.fn() }, "s", types)).toThrow(/keyless/);
    const joined = { ...REFERENCE, panels: { p: { ...REFERENCE.panels.programs, join: "JOIN x ON x.k = $1" } } };
    expect(() => drawerHandler(joined, { query: vi.fn() }, "s", types)).toThrow(/keyless/);
    const scoped = { ...REFERENCE, panels: { p: { ...REFERENCE.panels.programs, where: "t.customer_number = {c}" } } };
    expect(() => drawerHandler(scoped, { query: vi.fn() }, "s", types)).toThrow(/keyless/);
  });
});

describe("premiseHandler", () => {
  const found = { header: { premise_number: "p-1", sqft: "2061", pv_probability_pct: 100, source_version: "42", built_at: "t" }, bills: [{ bill_id: "b", total_kwh: 800 }], timeline: [] };

  it("returns header, version and every panel (missing panels as [])", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [found] });
    const { r, out } = res();
    await premiseHandler({ query }, "s", types)(req({ premise_number: "p-1" }), out);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.any(String), ["p-1"]);
    expect(r.statusCode).toBe(200);
    const body = r.body as Record<string, unknown>;
    expect(body).toMatchObject({ source_version: "42", built_at: "t", header: { premise_number: "p-1", sqft: "2061", pv_probability_pct: "100.0" }, bills: [{ bill_id: "b", total_kwh: "800.0" }] });
    for (const k of Object.keys(PREMISE_PANELS)) expect(Array.isArray(body[k])).toBe(true);
    expect(r.headers["Server-Timing"]).toMatch(/^lakebase;dur=\d+$/);
  });

  it("404s an unknown key", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ header: null, bills: [] }] });
    const { r, out } = res();
    await premiseHandler({ query }, "s", types)(req({ premise_number: "p-2" }), out);
    expect(r.statusCode).toBe(404);
  });

  it.each(["", "x' OR '1'='1", "a".repeat(65)])("400s key %j without querying", async (k) => {
    const query = vi.fn();
    const { r, out } = res();
    await premiseHandler({ query }, "s", types)(req({ premise_number: k }), out);
    expect(r.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it("retries a connection error once, then answers", async () => {
    const query = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("Connection terminated unexpectedly"), {}))
      .mockResolvedValueOnce({ rows: [found] });
    const { r, out } = res();
    await premiseHandler({ query }, "s", types)(req({ premise_number: "p-1" }), out);
    expect(query).toHaveBeenCalledTimes(2);
    expect(r.statusCode).toBe(200);
  });

  it("503s a query error without retrying it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const query = vi.fn().mockRejectedValue(Object.assign(new Error("relation does not exist"), { code: "42P01" }));
    const { r, out } = res();
    await premiseHandler({ query }, "s", types)(req({ premise_number: "p-3" }), out);
    expect(query).toHaveBeenCalledTimes(1);
    expect(r.statusCode).toBe(503);
  });

  it("503s after the timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { r, out } = res();
    const p = premiseHandler({ query: () => new Promise(() => {}) }, "s", types)(req({ premise_number: "p-4" }), out);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 1);
    await p;
    expect(r.statusCode).toBe(503);
    vi.useRealTimers();
  });

  it("an open breaker fails fast without querying", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const breaker = circuitBreaker(2, 5_000);
    const query = vi.fn().mockRejectedValue(new Error("boom"));
    const h = premiseHandler({ query }, "s", types, breaker);
    for (let i = 0; i < 2; i++) await h(req({ premise_number: "p-5" }), res().out);
    expect(query).toHaveBeenCalledTimes(2);
    const { r, out } = res();
    await h(req({ premise_number: "p-5" }), out);
    expect(query).toHaveBeenCalledTimes(2);
    expect(r.statusCode).toBe(503);
  });
});

describe("contract mismatch", () => {
  it("a spec column missing from the synced table is a 500 that doesn't trip the breaker", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = async () => { const m = allTypes(); m.get("serving_bills_v1")!.delete("total_kwh"); return m; };
    const breaker = circuitBreaker(1, 60_000);
    const query = vi.fn();
    const h = premiseHandler({ query }, "s", broken, breaker);
    const { r, out } = res();
    await h(req({ premise_number: "p-1" }), out);
    expect(r.statusCode).toBe(500);
    expect(query).not.toHaveBeenCalled();
    expect(breaker.allow()).toBe(true);
  });

  it("an undefined column in join/where SQL is a 500; a missing table or grant a 503; neither trips the shared breaker", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const breaker = circuitBreaker(1, 60_000);
    const pgErr = (code: string) => Object.assign(new Error(code), { code });
    for (const [code, status] of [["42703", 500], ["42P01", 503], ["42501", 503]] as const) {
      const h = drawerHandler(CUSTOMER_DRAWER, { query: vi.fn().mockRejectedValue(pgErr(code)) }, "s", types, breaker);
      const { r, out } = res();
      await h(req({ account_number: "a-1" }), out);
      expect(r.statusCode).toBe(status);
    }
    const notVisible = columnTypesLoader({ query: vi.fn().mockResolvedValue({ rows: [] }) }, "s", ["serving_account_profile_v1"]);
    const { r, out } = res();
    await drawerHandler(CUSTOMER_DRAWER, { query: vi.fn() }, "s", notVisible, breaker)(req({ account_number: "a-1" }), out);
    expect(r.statusCode).toBe(503);
    expect(breaker.allow()).toBe(true);
    // The premise drawer still answers.
    const ok = vi.fn().mockResolvedValue({ rows: [{ header: { premise_number: "p-1" } }] });
    const p = res();
    await premiseHandler({ query: ok }, "s", types, breaker)(req({ premise_number: "p-1" }), p.out);
    expect(p.r.statusCode).toBe(200);
  });
});

describe("servicePointMetersHandler", () => {
  it("returns the meter list for a service point", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ meters: [{ meter_number: "m1" }] }] });
    const { r, out } = res();
    await servicePointMetersHandler({ query }, "s", types)(req({ service_point_number: "sp1" }), out);
    expect(query.mock.calls[0][0]).toContain("serving_meter_installations_v1 t WHERE t.service_point_number = $1");
    expect(r.body).toEqual({ meters: [{ meter_number: "m1" }] });
  });
});

describe("columnTypesLoader", () => {
  it("reads the schema's types once, and retries after a failure", async () => {
    const query = vi.fn()
      .mockRejectedValueOnce(new Error("relation boom"))
      .mockResolvedValue({ rows: [{ table_name: "a", column_name: "x", data_type: "real" }] });
    const load = columnTypesLoader({ query }, "s", ["a"]);
    await expect(load()).rejects.toThrow("relation boom");
    expect((await load()).get("a")?.get("x")).toBe("real");
    await load();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][1]).toEqual(["s"]);
  });

  it("doesn't keep a read missing a required table (before grants or sync)", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValue({ rows: [{ table_name: "a", column_name: "x", data_type: "text" }] });
    const load = columnTypesLoader({ query }, "s", ["a"]);
    await expect(load()).rejects.toThrow(/not visible.*a/);
    expect((await load()).has("a")).toBe(true);
  });
});

describe("helpers", () => {
  it("classifies connection errors", () => {
    expect(isConnectionError(Object.assign(new Error("x"), { code: "08006" }))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("x"), { code: "57P01" }))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isConnectionError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("syntax"), { code: "42601" }))).toBe(false);
  });

  it("queryWithRetry gives up after one retry", async () => {
    const err = Object.assign(new Error("x"), { code: "08006" });
    const query = vi.fn().mockRejectedValue(err);
    await expect(queryWithRetry({ query }, "q", [], async () => {})).rejects.toBe(err);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("breaker closes again after openMs", () => {
    let t = 0;
    const b = circuitBreaker(1, 100, () => t);
    b.failure();
    expect(b.allow()).toBe(false);
    t = 101;
    expect(b.allow()).toBe(true);
  });
});

describe("Lakebase build (status sources)", () => {
  const pgErr = (code: string) => Object.assign(new Error(code), { code });
  const quiet = () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    return { err, log, done: () => { err.mockRestore(); log.mockRestore(); } };
  };

  it("reads one row of the post-sync marker, and nothing else", async () => {
    expect(statusSql("s")).toBe(
      `SELECT t.source_version, to_char(t."built_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "built_at" FROM "s".${SYNC_STATE_TABLE} t LIMIT 1`);
    expect(() => statusSql("s;x")).toThrow(/invalid serving schema/);
    const db = { query: vi.fn(async (_t: string, _p?: unknown[]) => ({ rows: [{ source_version: "7", built_at: "at" }] })) };
    expect(await lakebaseStatusSources(db, "s").lakebaseVersion()).toEqual({ source_version: "7", built_at: "at" });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toBe(statusSql("s"));
  });

  for (const [what, answer, perRead] of [
    ["missing (42P01)", () => { throw pgErr("42P01"); }, 2], // + the readability probe
    ["empty", () => ({ rows: [] }), 1],
  ] as const) {
    it(`a marker that is ${what} is an unknown build, logged once`, async () => {
      const q = quiet();
      try {
        const db = { query: vi.fn(async (t: string, _p?: unknown[]) => (t.includes(SYNC_STATE_TABLE) ? answer() : { rows: [{ "?column?": 1 }] })) };
        const src = lakebaseStatusSources(db, "s");
        expect(await src.lakebaseVersion()).toEqual({ source_version: null, built_at: null });
        await src.lakebaseVersion();
        expect(db.query).toHaveBeenCalledTimes(2 * perRead);
        expect(q.err).toHaveBeenCalledTimes(1);
        expect(await servingStatus({ lakebaseVersion: src.lakebaseVersion })()).toEqual({ lakebase: { source_version: null, built_at: null } });
      } finally { q.done(); }
    });
  }

  it("a marker that appears later is used at once, and that is logged", async () => {
    const q = quiet();
    try {
      let present = false;
      const db = { query: vi.fn(async (t: string, _p?: unknown[]) => {
        if (!t.includes(SYNC_STATE_TABLE)) return { rows: [{ "?column?": 1 }] }; // the readability probe
        if (!present) throw pgErr("42P01");
        return { rows: [{ source_version: "7", built_at: "at" }] };
      }) };
      const src = lakebaseStatusSources(db, "s");
      await src.lakebaseVersion();
      present = true;
      expect(await src.lakebaseVersion()).toEqual({ source_version: "7", built_at: "at" });
      expect(q.log).toHaveBeenCalledTimes(1);
    } finally { q.done(); }
  });

  it("no marker and the serving tables can't be read either (a wrong schema): health is not ok", async () => {
    const q = quiet();
    try {
      const db = { query: vi.fn(async (_t: string, _p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> => { throw pgErr("42P01"); }) };
      const src = lakebaseStatusSources(db, "s");
      await expect(src.lakebaseVersion()).rejects.toThrow("42P01");
      expect(db.query.mock.calls[1][0]).toBe('SELECT 1 FROM "s".serving_premise_profile_v1 LIMIT 1');
      const { r, out } = res();
      await healthHandler(servingStatus({ lakebaseVersion: src.lakebaseVersion }))(req({}), out);
      expect(r.body).toMatchObject({ ok: false, lakebase: null });
    } finally { q.done(); }
  });

  for (const code of ["42501", "XX000"]) {
    it(`a marker read failing ${code} throws, so health reports Lakebase not ok`, async () => {
      const db = { query: vi.fn(async (_t: string, _p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> => { throw pgErr(code); }) };
      const src = lakebaseStatusSources(db, "s");
      await expect(src.lakebaseVersion()).rejects.toThrow(code);
      const { r, out } = res();
      await healthHandler(servingStatus({ lakebaseVersion: src.lakebaseVersion }))(req({}), out);
      expect(r.body).toMatchObject({ ok: false, lakebase: null });
    });
  }
});

describe("servingStatus", () => {
  const T0 = Date.parse("2026-11-06T17:00:00Z");
  it("caches the marker read for 10 s", async () => {
    let t = T0;
    const lakebaseVersion = vi.fn(async () => ({ source_version: "1", built_at: "b" }));
    const s = servingStatus({ lakebaseVersion }, () => t);
    expect(await s()).toEqual({ lakebase: { source_version: "1", built_at: "b" } });
    t = T0 + 5_000;
    await s();
    expect(lakebaseVersion).toHaveBeenCalledTimes(1);
    t = T0 + 11_000;
    await s();
    expect(lakebaseVersion).toHaveBeenCalledTimes(2);
  });

  it("a failed or hung read is null, not a throw or a wait", async () => {
    vi.useFakeTimers();
    for (const lakebaseVersion of [async () => { throw new Error("down"); }, () => new Promise<never>(() => {})]) {
      const p = servingStatus({ lakebaseVersion })();
      await vi.advanceTimersByTimeAsync(3_001);
      expect(await p).toEqual({ lakebase: null });
    }
    vi.useRealTimers();
  });

  it("health reports ok only when Lakebase answered", async () => {
    const { r, out } = res();
    await healthHandler(async () => ({ lakebase: { source_version: "1", built_at: "b" } }))(req({}), out);
    expect(r.body).toEqual({ ok: true, lakebase: { source_version: "1", built_at: "b" } });
    expect(r.headers["Cache-Control"]).toBe("no-store");
  });
});
