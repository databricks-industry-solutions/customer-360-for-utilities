// Customer-dot size floor by zoom (mapConstants.dotMinPixelsForZoom).
import { describe, expect, it } from "vitest";
import { DOT_MIN_PX_FULL, DOT_MIN_PX_SMALL, dotMinPixelsForZoom } from "../../client/src/mapConstants";

describe("dotMinPixelsForZoom", () => {
  it("is small zoomed out, full size by zoom 14, linear between", () => {
    expect(dotMinPixelsForZoom(8)).toBe(DOT_MIN_PX_SMALL);
    expect(dotMinPixelsForZoom(11)).toBe(DOT_MIN_PX_SMALL);
    expect(dotMinPixelsForZoom(12.5)).toBeCloseTo((DOT_MIN_PX_SMALL + DOT_MIN_PX_FULL) / 2);
    expect(dotMinPixelsForZoom(14)).toBe(DOT_MIN_PX_FULL);
    expect(dotMinPixelsForZoom(18)).toBe(DOT_MIN_PX_FULL);
  });
});
