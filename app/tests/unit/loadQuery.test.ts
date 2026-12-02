// The map routes read query files directly; in obo mode app.yaml renames them
// to <key>.obo.sql, so loadQuery must find either name.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

function queriesDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "c360-queries-"));
  mkdirSync(join(root, "config", "queries"), { recursive: true });
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(root, "config", "queries", name), sql);
  return root;
}

describe("loadQuery", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["sp layout", { "exec_map_cells.sql": "SELECT 'sp'" }, "SELECT 'sp'"],
    ["obo layout (renamed)", { "exec_map_cells.obo.sql": "SELECT 'obo'" }, "SELECT 'obo'"],
  ])("reads the %s", async (_label, files, expected) => {
    vi.spyOn(process, "cwd").mockReturnValue(queriesDir(files));
    vi.resetModules(); // fresh query cache
    const { loadQuery } = await import("../../server/geniePlugin");
    expect(loadQuery("exec_map_cells")).toBe(expected);
  });
});
