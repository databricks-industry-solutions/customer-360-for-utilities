// The SQL shown for a saved focus group (server/focusGroupSql.ts) and the
// figures saved with one (map/savedGroups.statsFromAnalytics).
import { describe, expect, it } from "vitest";
import { focusGroupSql } from "../../server/focusGroupSql";
import { statsFromAnalytics } from "../../client/src/map/savedGroups";

describe("focusGroupSql", () => {
  it("returns an Ask the Map query as saved, without a trailing semicolon", () => {
    expect(focusGroupSql({ kind: "sql", sql: "  SELECT customer_id FROM t;  " }, "c", "s")).toBe("SELECT customer_id FROM t");
  });
  it("writes attribute filters one condition per line", () => {
    const sql = focusGroupSql({ kind: "filters", filters: { customerClasses: "residential", issueFlags: "payment_stress,high_complaints" } }, "c", "s");
    expect(sql).toBe(
      "SELECT c.customer_id\nFROM c.s.dim_customer c\nWHERE 1=1\n  AND c.customer_class IN ('residential')\n" +
      "  AND (c.payment_stressed_flag OR c.recent_complaint_count_90d >= 2)");
  });
  it("lists hex cells, with premise_id only when the group is pinned to premises", () => {
    const cust = focusGroupSql({ kind: "hexes", resolution: 8, cells: ["882a100d2dfffff", "882a100d2bfffff"], grain: "customer" }, "c", "s");
    expect(cust).toMatch(/^-- Customer grain/);
    expect(cust).toMatch(/SELECT DISTINCT b\.customer_id\n/);
    expect(cust).toMatch(/WHERE h3\.h3_res8 IN \(\n  h3_stringtoh3\('882a100d2dfffff'\), h3_stringtoh3\('882a100d2bfffff'\)\n\)/);
    expect(focusGroupSql({ kind: "hexes", resolution: 8, cells: ["882a100d2dfffff"], grain: "premise" }, "c", "s"))
      .toMatch(/SELECT DISTINCT b\.customer_id, b\.premise_id/);
  });
  it("writes a drawn area as a closed polygon, with its filters and complaint theme", () => {
    const sql = focusGroupSql({
      kind: "shape", polygon: [[-87.9, 41.9], [-87.8, 41.9], [-87.8, 42]], grain: "premise",
      filters: { usageBands: "high" }, complaintTheme: "billing_dispute",
    }, "c", "s");
    expect(sql).toMatch(/POLYGON\(\(\n      -87\.9 41\.9, -87\.8 41\.9, -87\.8 42, -87\.9 41\.9\n    \)\)/);
    expect(sql).toMatch(/ST_Point\(h3\.longitude, h3\.latitude\)\)\n  AND c\.usage_band IN \('high'\)\n  AND EXISTS/);
    expect(sql).toMatch(/cc\.sub_category = 'billing_dispute'/);
  });
});

describe("statsFromAnalytics", () => {
  it("keeps the key figures, coercing warehouse strings and dropping bad theme names", () => {
    const s = statsFromAnalytics({
      n: 10, residential: 8, commercial: 2, distinctOwners: 3,
      issues: {
        payment_stressed: 4, churn_high: 1, critical_care: 0, complaints_2plus: "2" as unknown as number, heavy_outages: 1,
        total_complaints_90d: 9, avg_digital_adoption: 41.6, avg_outage_min: "88.2" as unknown as number,
      },
      load: { groupKwh: 700, territoryKwh: null },
      themes: [{ sub_category: "billing_dispute", n: 5 }, { sub_category: "bad'name", n: 1 }],
    });
    expect(s).toMatchObject({
      sampleSize: 10, residential: 8, owners: 3, paymentStressed: 4, complaints2plus: 2,
      avgOutageMin: 88.2, avgMonthlyKwh: 700, territoryMonthlyKwh: null,
      topThemes: [{ theme: "billing_dispute", n: 5 }],
    });
  });
});
