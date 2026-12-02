// Saved focus groups (client/src/map/savedGroups.ts): the active cohort's
// definer as a storable definition, and a stored shape back to territory rows.
import { describe, expect, it } from "vitest";
import { boundsOf, definitionFor, describeDefinition, rowsInShape, stringsToTerritoryFilters, thinRing } from "../../client/src/map/savedGroups";
import { unusedGroupName, type SavedFocusGroup } from "../../client/src/appState";
import { focusDefinition } from "../../server/appState";

const square: [number, number][] = [[-88, 41], [-87, 41], [-87, 42], [-88, 42]];

describe("definitionFor", () => {
  it("keeps the query of an Ask the Map group", () => {
    expect(definitionFor({ sql: " SELECT customer_id FROM t " }, null)).toEqual({ kind: "sql", sql: "SELECT customer_id FROM t" });
  });
  it("keeps attribute filters", () => {
    expect(definitionFor({ filters: { usageBands: "high", issueFlags: "" } }, null)).toEqual({ kind: "filters", filters: { usageBands: "high", issueFlags: "" } });
  });
  it("saves a clicked hex and drawn hexes as cells with their grain", () => {
    expect(definitionFor({ hex: { cellId: "882a100d2dfffff", resolution: 8 }, grain: "customer" }, null))
      .toEqual({ kind: "hexes", resolution: 8, cells: ["882a100d2dfffff"], grain: "customer" });
    expect(definitionFor({ hexes: ["a", "b"], hexRes: 7, grain: "premise" }, square))
      .toEqual({ kind: "hexes", resolution: 7, cells: ["a", "b"], grain: "premise" });
    expect(definitionFor({ hexes: Array(4001).fill("a"), hexRes: 7 }, null)).toBeNull();
  });
  it("saves a drawn area as its outline (not its build-tied rows), with what it was drawn over", () => {
    const d = definitionFor({ rows: "AAEC", grain: "premise" }, square, { filters: { usageBands: "high", customerClasses: "" }, complaintTheme: "high_bill" });
    expect(d).toEqual({ kind: "shape", polygon: square, grain: "premise", filters: { usageBands: "high", customerClasses: "" }, complaintTheme: "high_bill" });
    expect(definitionFor({ rows: "AAEC" }, square, { filters: { usageBands: "" } })).toEqual({ kind: "shape", polygon: square, grain: null });
    expect(definitionFor({ rows: "AAEC" }, null)).toBeNull(); // no outline
    // Drawn over the server's dots: only territory dots can be drawn again on load.
    expect(definitionFor({ accountNumbers: ["a1"] }, square)).toBeNull();
    expect(definitionFor({ premiseNumbers: ["p1"] }, square)).toBeNull();
  });
  it("only produces definitions the server accepts", () => {
    const many = Array.from({ length: 2500 }, (_, k) => [-88 + k / 2500, 41 + (k % 2) / 10] as [number, number]);
    for (const d of [
      definitionFor({ sql: "WITH a AS (SELECT 1) SELECT * FROM a" }, null),
      definitionFor({ filters: { customerClasses: "residential,small_commercial" } }, null),
      definitionFor({ hex: { cellId: "882a100d2dfffff", resolution: 8 } }, null),
      definitionFor({ rows: "AA" }, many, { complaintTheme: "late_fee" }),
    ]) expect(focusDefinition.safeParse(d).success).toBe(true);
  });
});

describe("unusedGroupName", () => {
  const g = (name: string) => ({ name }) as SavedFocusGroup;
  it("numbers a name the user already has, case-insensitively", () => {
    expect(unusedGroupName("Loop", [])).toBe("Loop");
    expect(unusedGroupName("Loop", [g("loop"), g("Loop 2")])).toBe("Loop 3");
    expect(unusedGroupName("  ", [])).toBe("Focus group");
  });
});

describe("shapes", () => {
  it("thins a long lasso to the cap, keeping its first vertex", () => {
    const ring = Array.from({ length: 3000 }, (_, k) => [k, k] as [number, number]);
    const t = thinRing(ring, 1000);
    expect(t).toHaveLength(1000);
    expect(t[0]).toEqual([0, 0]);
    expect(thinRing(square)).toBe(square);
  });
  it("finds the territory rows inside the outline", () => {
    expect(boundsOf(square)).toEqual({ west: -88, east: -87, south: 41, north: 42 });
    const dots = { n: 3, rows: Int32Array.from([7, 3, 9]), positions: Float64Array.from([-87.5, 41.5, -86, 41.5, -87.9, 41.1]) };
    expect(Array.from(rowsInShape(dots, square))).toEqual([7, 9]);
    expect(rowsInShape({ ...dots, rows: null }, square)).toHaveLength(0);
  });
  it("parses filter strings as the territory's lists", () => {
    expect(stringsToTerritoryFilters({ usageBands: "high,low", issueFlags: "" }))
      .toEqual({ customerClasses: undefined, usageBands: ["high", "low"], engagementTiers: undefined, issueFlags: undefined });
    expect(describeDefinition({ kind: "hexes", resolution: 8, cells: ["a", "b"] })).toBe("2 hexes");
  });
});
