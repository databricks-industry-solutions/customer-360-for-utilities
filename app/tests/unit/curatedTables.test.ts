import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CURATED_TABLES } from "../../server/curatedTables";

describe("CURATED_TABLES", () => {
  it("matches the Genie space's CURATED list plus app_focus_set", () => {
    const src = readFileSync(join(__dirname, "../../setup/01_create_genie_space.py"), "utf8");
    const block = src.slice(src.indexOf("CURATED = ["), src.indexOf("]", src.indexOf("CURATED = [")));
    const names = [...block.replace(/#.*$/gm, "").matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(30);
    expect([...CURATED_TABLES].sort()).toEqual([...names, "app_focus_set"].sort());
  });
});
