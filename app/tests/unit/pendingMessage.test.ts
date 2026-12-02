// The line a pending panel shows.
import { describe, expect, it } from "vitest";
import { SLOW_AFTER_MS, formatElapsed, pendingMessage } from "../../client/src/hooks/pendingMessage";

describe("pendingMessage", () => {
  it("shows only the skeleton while a warehouse query is fast", () => {
    expect(pendingMessage("warehouse", SLOW_AFTER_MS - 1, null)).toBeNull();
    expect(pendingMessage("warehouse", 0, "RUNNING")).toBeNull();
  });
  it("names the warehouse with elapsed time once slow", () => {
    expect(pendingMessage("warehouse", 3_400, null)).toBe("Running on SQL warehouse… 3 s");
    expect(pendingMessage("warehouse", 3_400, "RUNNING")).toBe("Running on SQL warehouse… 3 s");
  });
  it.each(["STARTING", "STOPPED", "STOPPING"])("says the warehouse is starting for %s, slow or not", (s) => {
    expect(pendingMessage("warehouse", 0, s)).toBe("SQL warehouse starting… 0 s");
    expect(pendingMessage("warehouse", 75_000, s)).toBe("SQL warehouse starting… 1 m 15 s");
  });
  it.each(["DELETED", "DELETING"])("says the warehouse is unavailable for %s", (s) => {
    expect(pendingMessage("warehouse", 5_000, s)).toBe("SQL warehouse unavailable");
  });
  it("never names the warehouse for a Lakebase panel", () => {
    expect(pendingMessage("lakebase", 10_000, "STARTING")).toBeNull();
  });
});

describe("formatElapsed", () => {
  it.each([[0, "0 s"], [999, "0 s"], [59_999, "59 s"], [60_000, "1 m 00 s"], [-5, "0 s"]])("%i ms -> %s", (ms, out) => {
    expect(formatElapsed(ms)).toBe(out);
  });
});
