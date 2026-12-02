// Static contract for every app query file (config/queries/*.sql). No network.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = fileURLToPath(new URL("../../config/queries/", import.meta.url));
const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const read = (f: string) => readFileSync(join(DIR, f), "utf8");

// Every query key the client (useC360Query) and server (loadQuery) ask for.
function referencedQueryKeys(): string[] {
  const roots = ["../../client/src/", "../../server/"].map((r) => fileURLToPath(new URL(r, import.meta.url)));
  const keys = new Set<string>();
  const call = /(?:useC360Query(?:<[^>()]*>)?|loadQuery)\(\s*"(\w+)"/g;
  for (const root of roots) {
    for (const f of readdirSync(root, { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(f)) continue;
      for (const m of readFileSync(join(root, f), "utf8").matchAll(call)) keys.add(m[1]);
    }
  }
  return [...keys].sort();
}

// Blank out comments (`--`, `/* */`), string literals ('...' with '' escapes)
// and double-quoted text with a single scanner (backtick identifiers keep
// their name), so a ':' or a
// three-part name inside any of them doesn't count as code — and a `--`
// inside a string doesn't hide the rest of the line.
function code(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i], n = sql[i + 1];
    if (c === "-" && n === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else if (c === "`") {
      // Quoted identifier: keep the name (minus the backticks) so a literal
      // catalog written as `cat`.`schema`.`table` is still caught.
      const end = sql.indexOf("`", i + 1);
      out += end === -1 ? sql.slice(i + 1) : sql.slice(i + 1, end);
      i = end === -1 ? sql.length : end + 1;
    } else if (c === "'" || c === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === "\\") i += 2; // backslash escape (Databricks SQL)
        else if (sql[i] === c && sql[i + 1] === c) i += 2; // doubled-quote escape
        else if (sql[i] === c) { i++; break; }
        else i++;
      }
      out += c + c;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

describe("code()", () => {
  it("keeps a :param that follows a -- inside a string literal", () => {
    expect(code("WHERE x = '--' OR y = :foo")).toBe("WHERE x = '' OR y = :foo");
  });
  it("handles backslash-escaped quotes inside a literal", () => {
    expect(code("SELECT 'it\\'s :x', :y")).toBe("SELECT '', :y");
  });
  it("keeps backtick-quoted names so literal catalogs are still visible", () => {
    expect(code("FROM `cat`.`sch`.`tbl`")).toBe("FROM cat.sch.tbl");
  });
  it("drops :params inside block comments and literals", () => {
    expect(code("/* :a */ SELECT ':b', 'it''s' -- :c\nFROM t")).toBe("  SELECT '', '' \nFROM t");
  });
});

describe("query files", () => {
  it("are exactly the ones the app runs", () => {
    expect(files.map((f) => f.replace(/(\.obo)?\.sql$/, ""))).toEqual(referencedQueryKeys());
  });

  it.each(files)("%s declares exactly the :params it uses", (f) => {
    const sql = read(f);
    const declared = new Set([...sql.matchAll(/--\s*@param\s+(\w+)\s+\w+/g)].map((m) => m[1]));
    // `::` is a cast, not a parameter.
    const used = new Set([...code(sql).matchAll(/(?<![:\w]):([A-Za-z_]\w*)/g)].map((m) => m[1]));
    used.delete("workspaceId"); // injected by AppKit; must not be declared
    expect([...used].sort()).toEqual([...declared].sort());
  });

  it.each(files)("%s reads tables only through {{catalog}}.{{schema}}", (f) => {
    const c = code(read(f));
    // Every table read (FROM / JOIN target) that is a three-part name must be
    // the token form, never a literal catalog. (Struct access such as
    // alias.col.field elsewhere in the query is fine. Known gap: a table in a
    // comma join — FROM a, cat.sch.b — isn't checked; the app's queries use JOIN.)
    const literal = [...c.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_]\w*\.[A-Za-z_]\w*\.[A-Za-z_]\w*)/gi)].map((m) => m[1]);
    expect(literal).toEqual([]);
    expect(c).not.toMatch(/\{\{(?!catalog\}\}|schema\}\})/);
  });
});
