// GET /api/demo/cast (server/demoCast.ts): the tour's entities per dataset.
import { describe, expect, it } from "vitest";
import { castStatements, demoCastHandler, toCast } from "../../server/demoCast";

function res() {
  const r = { code: 200, body: undefined as unknown, status(c: number) { r.code = c; return r; }, json(b: unknown) { r.body = b; return r; } };
  return r;
}

describe("castStatements", () => {
  it("rejects a schema that isn't a plain identifier", () => {
    expect(() => castStatements('x"; DROP TABLE y; --')).toThrow(/invalid serving schema/);
  });
  it("quotes the schema and binds the centre as parameters", () => {
    const st = castStatements("c360_serving");
    expect(st.pv).toContain('"c360_serving".serving_premise_profile_v1');
    expect(st.pv).toContain("$1::float8");
    expect(st.chain).not.toContain("$1");
  });
});

describe("toCast", () => {
  it("maps each pick, and leaves out a role with no match or a single site", () => {
    const cast = toCast({
      pv: { premise_number: "p1", account_number: "a1", lat: 41.9, lon: -87.8 },
      chain: { account_number: "a2", customer_number: "c2", sites: [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }] },
      landlord: { owner_number: "o1", display_name: "Owner", sites: [{ lat: 1, lon: 2 }] },
    });
    expect(cast).toEqual({
      pv: { premise_number: "p1", account_number: "a1", at: { lat: 41.9, lon: -87.8 } },
      chain: { account_number: "a2", customer_number: "c2", sites: [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }] },
    });
    expect(toCast({})).toEqual({});
  });
});

describe("demoCastHandler", () => {
  it("400s without a valid centre", async () => {
    const h = demoCastHandler({ query: async () => ({ rows: [] }) }, "s");
    const r = res();
    await h({ query: { lat: "x", lon: "1" } } as never, r as never);
    expect(r.code).toBe(400);
  });

  it("answers from cache the second time", async () => {
    let calls = 0;
    const db = { query: async (text: string) => { calls++; return { rows: text.includes("premise_profile") ? [{ premise_number: "p", account_number: "a", lat: 1, lon: 2 }] : [] }; } };
    const h = demoCastHandler(db, "s");
    const r1 = res();
    await h({ query: { lat: "41.98", lon: "-87.85" } } as never, r1 as never);
    expect(r1.body).toEqual({ pv: { premise_number: "p", account_number: "a", at: { lat: 1, lon: 2 } } });
    await h({ query: { lat: "41.98", lon: "-87.85" } } as never, res() as never);
    expect(calls).toBe(3);
  });

  it("a failed role only drops that role, and isn't cached", async () => {
    let calls = 0;
    const db = { query: async (text: string) => {
      calls++;
      if (text.includes("owner")) throw Object.assign(new Error("boom"), { code: "XX000" });
      return { rows: text.includes("premise_profile") ? [{ premise_number: "p", account_number: "a", lat: 1, lon: 2 }] : [] };
    } };
    const h = demoCastHandler(db, "s");
    const r = res();
    await h({ query: { lat: "1", lon: "2" } } as never, r as never);
    expect(r.code ?? 200).toBe(200);
    expect(r.body).toEqual({ pv: { premise_number: "p", account_number: "a", at: { lat: 1, lon: 2 } } });
    const before = calls;
    await h({ query: { lat: "1", lon: "2" } } as never, res() as never);
    expect(calls).toBeGreaterThan(before);
  });

  it("503s when Lakebase fails", async () => {
    const h = demoCastHandler({ query: async () => { throw Object.assign(new Error("boom"), { code: "XX000" }); } }, "s");
    const r = res();
    await h({ query: { lat: "1", lon: "2" } } as never, r as never);
    expect(r.code).toBe(503);
  });
});
