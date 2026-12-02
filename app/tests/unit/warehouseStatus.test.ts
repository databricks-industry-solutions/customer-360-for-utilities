// Severity mapping for the warehouse-direct routes' cold-start status; must
// match AppKit's analytics publisher so one toast reads the same either way.
import { describe, expect, it } from "vitest";
import { severityForWarehouseState } from "../../client/src/hooks/warehouseSeverity";

describe("severityForWarehouseState", () => {
  it("publishes nothing for RUNNING", () => expect(severityForWarehouseState("RUNNING")).toBeNull());
  it.each(["STARTING", "STOPPED", "STOPPING"])("%s is pending", (s) => expect(severityForWarehouseState(s)).toBe("pending"));
  it.each(["DELETED", "DELETING"])("%s is an error", (s) => expect(severityForWarehouseState(s)).toBe("error"));
});
