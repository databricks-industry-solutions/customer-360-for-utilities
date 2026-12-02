// Pure server logic: filter-SQL builder, grain validation, token resolution and
// the Statement Execution client. fetch is stubbed; no network.
import type { Request } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFilterSql } from "../../server/geniePlugin";
import { isValidGrain } from "../../server/grainContract";

const req = (headers: Record<string, string> = {}) => ({ headers }) as unknown as Request;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("buildFilterSql", () => {
  it("is empty with no filters", () => {
    expect(buildFilterSql({})).toBe("");
  });

  it("builds IN lists and flag ORs", () => {
    expect(buildFilterSql({ customerClasses: "residential, commercial", issueFlags: "liheap,churn_high" }))
      .toBe(" AND c.customer_class IN ('residential','commercial') AND (c.churn_risk_band = 'high' OR c.liheap_eligible)");
  });

  it("drops tokens that could break out of the inlined literal", () => {
    const sql = buildFilterSql({ usageBands: "high,x' OR '1'='1,low;DROP TABLE t" });
    expect(sql).toBe(" AND c.usage_band IN ('high')");
  });

  it("ignores unknown issue flags", () => {
    expect(buildFilterSql({ issueFlags: "nope" })).toBe("");
  });
});

describe("isValidGrain", () => {
  it.each(["customer", "account", "premise"])("accepts %s", (g) => expect(isValidGrain(g)).toBe(true));
  it.each(["Premise", "", null, 1, "owner"])("rejects %s", (g) => expect(isValidGrain(g)).toBe(false));
});

describe("resolveToken", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const k of ["DATABRICKS_CLIENT_ID", "DATABRICKS_CLIENT_SECRET", "DATABRICKS_TOKEN", "DATABRICKS_AUTH_MODE"]) {
      vi.stubEnv(k, undefined);
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sp mode prefers the minted SP token over the forwarded user token", async () => {
    vi.stubEnv("DATABRICKS_CLIENT_ID", "id");
    vi.stubEnv("DATABRICKS_CLIENT_SECRET", "secret");
    const fetchMock = vi.fn().mockResolvedValue(json({ access_token: "sp-token", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);
    const { resolveToken } = await import("../../server/dbx");
    expect(await resolveToken(req({ "x-forwarded-access-token": "user" }), "https://h")).toBe("sp-token");
    expect(fetchMock).toHaveBeenCalledWith("https://h/oidc/v1/token", expect.objectContaining({ method: "POST" }));
  });

  it("sp mode falls back to the forwarded token when the mint fails", async () => {
    vi.stubEnv("DATABRICKS_CLIENT_ID", "id");
    vi.stubEnv("DATABRICKS_CLIENT_SECRET", "secret");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("no", { status: 401 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { resolveToken } = await import("../../server/dbx");
    expect(await resolveToken(req({ "x-forwarded-access-token": "user" }), "https://h")).toBe("user");
  });

  it("obo mode uses the forwarded user token and never mints", async () => {
    vi.stubEnv("DATABRICKS_AUTH_MODE", "obo");
    vi.stubEnv("DATABRICKS_CLIENT_ID", "id");
    vi.stubEnv("DATABRICKS_CLIENT_SECRET", "secret");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { resolveToken } = await import("../../server/dbx");
    expect(await resolveToken(req({ "x-forwarded-access-token": "user" }), "https://h")).toBe("user");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns undefined with no credentials at all", async () => {
    const { resolveToken } = await import("../../server/dbx");
    expect(await resolveToken(req(), "https://h")).toBeUndefined();
  });
});

describe("runStatement", () => {
  afterEach(() => vi.unstubAllGlobals());

  const manifest = (chunks: number) => ({
    total_chunk_count: chunks,
    schema: { columns: [
      { name: "id", type_name: "LONG" },
      { name: "flag", type_name: "BOOLEAN" },
      { name: "name", type_name: "STRING" },
    ] },
  });

  it("coerces numeric/boolean columns and follows every result chunk", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({
        statement_id: "s1", status: { state: "SUCCEEDED" }, manifest: manifest(2),
        result: { data_array: [["1", "true", "a"]] },
      }))
      .mockResolvedValueOnce(json({ data_array: [["2", "false", null]] }));
    vi.stubGlobal("fetch", fetchMock);
    const { runStatement } = await import("../../server/dbx");
    const rows = await runStatement("https://h", "t", "wh", "SELECT 1");
    expect(rows).toEqual([{ id: 1, flag: true, name: "a" }, { id: 2, flag: false, name: null }]);
    expect(fetchMock.mock.calls[1][0]).toBe("https://h/api/2.0/sql/statements/s1/result/chunks/1");
  });

  it("surfaces a failed statement's error message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({
      statement_id: "s1", status: { state: "FAILED", error: { message: "TABLE_OR_VIEW_NOT_FOUND" } },
    })));
    const { runStatement } = await import("../../server/dbx");
    await expect(runStatement("https://h", "t", "wh", "SELECT 1")).rejects.toThrow(/FAILED: TABLE_OR_VIEW_NOT_FOUND/);
  });

  it("surfaces a rejected submit", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("forbidden", { status: 403 })));
    const { runStatement } = await import("../../server/dbx");
    await expect(runStatement("https://h", "t", "wh", "SELECT 1")).rejects.toThrow(/submit 403: forbidden/);
  });
});
