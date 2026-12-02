// Request guards for the data routes (server/routeGuards.ts),
// plus the curated-only cohort allow-list (server/cohortSql.ts).
import { describe, expect, it, vi } from "vitest";
import { limitPerActor, publicError, scopedSessionId, securityHeaders, SECURITY_HEADERS } from "../../server/routeGuards";
import { checkCohortSql } from "../../server/cohortSql";

const req = (user?: string) => ({ headers: user ? { "x-forwarded-user": user } : {}, ip: "10.0.0.1" }) as any;
const res = () => {
  const r: any = { headers: {} as Record<string, string>, code: 200, body: undefined };
  r.setHeader = (k: string, v: string) => { r.headers[k] = v; };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
};

describe("publicError", () => {
  it("never returns the upstream message", () => {
    const e = new Error("statement FAILED: SELECT ssn FROM main.s.raw_customer WHERE x = 'secret'");
    expect(publicError(e)).not.toMatch(/raw_customer|secret|SELECT/);
  });
  it("tells the viewer when it's a permissions problem", () => {
    expect(publicError(new Error("[INSUFFICIENT_PERMISSIONS] User does not have SELECT"))).toMatch(/access/);
  });
});

describe("limitPerActor", () => {
  it("returns 429 once an actor is over the limit, per actor", () => {
    const mw = limitPerActor(2, 60_000);
    const next = vi.fn();
    for (let i = 0; i < 2; i++) mw(req("a"), res(), next);
    const r = res();
    mw(req("a"), r, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(r.code).toBe(429);
    mw(req("b"), res(), next);
    expect(next).toHaveBeenCalledTimes(3);
  });
});

describe("scopedSessionId", () => {
  it("differs per actor for the same client id and is stable", () => {
    const a = scopedSessionId(req("alice"), "abc-123");
    expect(a).toBe(scopedSessionId(req("alice"), "abc-123"));
    expect(a).not.toBe(scopedSessionId(req("bob"), "abc-123"));
    expect(a).toMatch(/^s[0-9a-f]{40}$/);
  });
  it("rejects malformed ids and requests without an actor", () => {
    expect(scopedSessionId(req("alice"), "x' OR 1=1 --")).toBeUndefined();
    expect(scopedSessionId(req("alice"), 42)).toBeUndefined();
    expect(scopedSessionId(req(), "abc")).toBeUndefined();
  });
});

describe("securityHeaders", () => {
  it("sets the CSP and nosniff", () => {
    const r = res();
    securityHeaders(req(), r, () => {});
    expect(r.headers).toEqual(SECURITY_HEADERS);
    expect(r.headers["Content-Security-Policy"]).toMatch(/img-src 'self'/);
    expect(r.headers["X-Content-Type-Options"]).toBe("nosniff");
  });
});

describe("cohort allow-list is curated tables only", () => {
  it("rejects raw, serving and other non-curated tables in the same schema", () => {
    for (const t of ["raw_customer", "serving_map_premise_v1", "serving_map_premise_v1_src", "ml_complaint_features"]) {
      expect(checkCohortSql(`SELECT customer_id FROM main.customer_360.${t}`, "main", "customer_360")).toMatch(/not readable/);
    }
  });
  it("still accepts curated tables and metric views", () => {
    expect(checkCohortSql("SELECT customer_id FROM main.customer_360.dim_customer", "main", "customer_360")).toBeNull();
    expect(checkCohortSql("SELECT customer_id FROM main.customer_360.fact_customer_complaints", "main", "customer_360")).toBeNull();
  });
});
