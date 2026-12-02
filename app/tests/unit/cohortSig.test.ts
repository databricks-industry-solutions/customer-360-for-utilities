// Cohort SQL provenance (server/cohortSig.ts): /api/focus/set only runs SQL
// the server signed when it returned a Genie answer.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetCohortSigKey, signCohortSql, verifyCohortSql } from "../../server/cohortSig";

const SQL = "SELECT customer_id FROM main.customer_360.dim_customer WHERE customer_class = 'residential'";

describe("cohortSig", () => {
  const saved = process.env.DATABRICKS_CLIENT_SECRET;
  beforeEach(() => { process.env.DATABRICKS_CLIENT_SECRET = "test-secret"; resetCohortSigKey(); });
  afterEach(() => {
    if (saved === undefined) delete process.env.DATABRICKS_CLIENT_SECRET; else process.env.DATABRICKS_CLIENT_SECRET = saved;
    resetCohortSigKey();
  });

  it("verifies its own signature, ignoring the trim and trailing semicolon focus/set applies", () => {
    const sig = signCohortSql(SQL, "main", "customer_360");
    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verifyCohortSql(SQL, sig, "main", "customer_360")).toBe(true);
    expect(verifyCohortSql(`  ${SQL};  `, sig, "main", "customer_360")).toBe(true);
    expect(verifyCohortSql(`${SQL} ; ;`, signCohortSql(`${SQL};;`, "main", "customer_360"), "main", "customer_360")).toBe(true);
  });

  it("refuses edited SQL, another schema, and missing or malformed signatures", () => {
    const sig = signCohortSql(SQL, "main", "customer_360");
    expect(verifyCohortSql(SQL.replace("dim_customer", "dim_customer, main.customer_360_feedback.app_feedback"), sig, "main", "customer_360")).toBe(false);
    expect(verifyCohortSql(SQL, sig, "main", "other")).toBe(false);
    expect(verifyCohortSql(SQL, undefined, "main", "customer_360")).toBe(false);
    expect(verifyCohortSql(SQL, "x", "main", "customer_360")).toBe(false);
    expect(verifyCohortSql(SQL, sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A"), "main", "customer_360")).toBe(false);
  });

  it("keys on the client secret, so replicas agree and a rotated secret invalidates", () => {
    const sig = signCohortSql(SQL, "main", "customer_360");
    resetCohortSigKey();
    expect(verifyCohortSql(SQL, sig, "main", "customer_360")).toBe(true);
    process.env.DATABRICKS_CLIENT_SECRET = "rotated";
    resetCohortSigKey();
    expect(verifyCohortSql(SQL, sig, "main", "customer_360")).toBe(false);
  });
});
