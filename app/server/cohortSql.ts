// Checks a user-supplied cohort query (an Ask the Map answer, or a saved
// group's recipe) before /api/focus/set runs it as the app service principal,
// which can read more than the curated schema (the feedback table, for one).
// The query may only read the curated tables (CURATED_TABLES): the schema
// also holds raw, serving and app tables, so membership is checked by name.
//
// The check is lexical, on the query with its comments and string literals
// removed, and refuses what it does not model rather than guessing:
//   - every table after FROM / JOIN / TABLE, a comma in a FROM list, or the
//     brackets of a bracketed relation is either a CTE the query defines or
//     `<catalog>.<schema>.<table>` in the curated schema, and not an app_*
//     table other than app_focus_set;
//   - no table-valued functions, IDENTIFIER(), file paths, pipe syntax, AI or
//     other functions that reach outside the warehouse.
// Genie always writes fully qualified table names, so its answers pass.

import { CURATED_TABLES } from "./curatedTables";

const BLOCKED_FUNCTIONS = new Set([
  "identifier", "http_request", "remote_query", "secret", "try_secret", "list_secrets",
  "table_changes", "cloud_files", "vector_search", "session_user", "reflect", "java_method",
  "try_reflect",
]);
const blockedFunction = (fn: string) =>
  BLOCKED_FUNCTIONS.has(fn) || fn.startsWith("read_") || fn.startsWith("ai_");
// Words that end a FROM list at their depth.
const CLAUSE_END = new Set([
  "where", "group", "having", "order", "limit", "offset", "union", "intersect", "except",
  "minus", "window", "qualify", "cluster", "distribute", "sort", "pivot", "unpivot", "select",
]);
const ALLOWED_APP_TABLES = new Set(["app_focus_set"]);
// SQL functions whose arguments use FROM (`EXTRACT(YEAR FROM d)`); a FROM
// directly inside one is not a table reference.
const FROM_ARG_FUNCTIONS = new Set(["extract", "trim", "substring", "substr", "overlay", "position"]);
const SUBQUERY_START = new Set(["select", "with", "values", "from", "table"]);

type Tok =
  | { k: "name"; parts: string[]; quoted: boolean[] }
  | { k: "p"; v: string };

// Pass 1, the way Databricks' lexer reads it: every comment becomes a space
// (so `a/**/.b` is the name a.b, as Spark sees it) and every string literal
// an empty one. Backquoted identifiers are copied as they are.
function scrub(sql: string): string | { error: string } {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      // Ends at \r or \n; a backslash before the newline continues it.
      while (i < n && !((sql[i] === "\n" || sql[i] === "\r") && sql[i - 1] !== "\\")) i++;
      out += " ";
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      // Bracketed comments nest in Databricks SQL.
      let d = 0;
      while (i < n) {
        if (sql[i] === "/" && sql[i + 1] === "*") { d++; i += 2; }
        else if (sql[i] === "*" && sql[i + 1] === "/") { d--; i += 2; if (d === 0) break; }
        else i++;
      }
      if (d !== 0) return { error: "unterminated comment" };
      out += " ";
      continue;
    }
    // A raw string (r'...') has no escapes.
    const raw = (c === "r" || c === "R") && (sql[i + 1] === "'" || sql[i + 1] === '"')
      && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? "");
    if (c === "'" || c === '"' || raw) {
      if (raw) i++;
      const q = sql[i];
      i++;
      while (i < n && sql[i] !== q) i += !raw && sql[i] === "\\" ? 2 : 1;
      if (i >= n) return { error: "unterminated string" };
      i++;
      out += " '' ";
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      while (j < n && !(sql[j] === "`" && sql[j + 1] !== "`")) j += sql[j] === "`" ? 2 : 1;
      if (j >= n) return { error: "unterminated identifier" };
      out += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Pass 2, over scrubbed SQL: identifiers (with `quoted` parts) merged into
// dotted chains; each empty string literal is one "''" token.
function tokenize(sql: string): Tok[] | string {
  const out: Tok[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" && sql[i + 1] === "'") { out.push({ k: "p", v: "''" }); i += 2; continue; }
    if (c === "`" || /[A-Za-z_]/.test(c)) {
      const parts: string[] = [];
      const quoted: boolean[] = [];
      for (;;) {
        if (sql[i] === "`") {
          let j = i + 1, s = "";
          while (j < n) {
            if (sql[j] === "`") { if (sql[j + 1] === "`") { s += "`"; j += 2; continue; } break; }
            s += sql[j++];
          }
          if (j >= n) return "unterminated identifier";
          parts.push(s); quoted.push(true); i = j + 1;
        } else if (/[A-Za-z_]/.test(sql[i] ?? "")) {
          let j = i;
          while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j++;
          parts.push(sql.slice(i, j)); quoted.push(false); i = j;
        } else break;
        // A dot followed by another identifier continues the chain.
        let j = i;
        while (j < n && /\s/.test(sql[j])) j++;
        if (sql[j] !== ".") break;
        j++;
        while (j < n && /\s/.test(sql[j])) j++;
        if (sql[j] === "`" || /[A-Za-z_]/.test(sql[j] ?? "")) { i = j; continue; }
        break;
      }
      out.push({ k: "name", parts, quoted });
      continue;
    }
    if (c === "|" && sql[i + 1] === ">") return "pipe syntax is not allowed";
    out.push({ k: "p", v: c });
    i++;
  }
  return out;
}

const word = (t: Tok | undefined): string | null =>
  t && t.k === "name" && t.parts.length === 1 && !t.quoted[0] ? t.parts[0].toLowerCase() : null;
const isP = (t: Tok | undefined, v: string) => !!t && t.k === "p" && t.v === v;

/** null when the query may run; otherwise why it may not. */
export function checkCohortSql(sql: string, catalog: string, schema: string): string | null {
  const clean = scrub(sql);
  if (typeof clean !== "string") return clean.error;
  const toks = tokenize(clean);
  if (typeof toks === "string") return toks;
  const cat = catalog.toLowerCase();
  const sch = schema.toLowerCase();

  // CTE names: `name AS (` and `name (cols) AS (`.
  const ctes = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== "name" || t.parts.length !== 1) continue;
    let j = i + 1;
    if (isP(toks[j], "(")) {
      let d = 0;
      for (; j < toks.length; j++) {
        if (isP(toks[j], "(")) d++;
        else if (isP(toks[j], ")") && --d === 0) { j++; break; }
      }
    }
    if (word(toks[j]) === "as" && isP(toks[j + 1], "(")) ctes.add(t.parts[0].toLowerCase());
  }

  const blockedApp = (name: string) => name.startsWith("app_") && !ALLOWED_APP_TABLES.has(name);
  // The token at a relation position. A "(" is handled by the main loop.
  // `lateral` is set when the relation is `LATERAL x`, so the caller can
  // check what follows it.
  let lateral = false;
  const checkRelation = (t: Tok | undefined, next: Tok | undefined): string | null => {
    lateral = false;
    if (!t || isP(t, "(")) return null;
    if (t.k !== "name") return "unexpected table reference";
    const w = word(t);
    if (w === "lateral") { lateral = true; return null; }
    if (w === "values") return null;
    if (isP(next, "(")) return `table function ${t.parts.join(".")}() is not allowed`;
    const parts = t.parts.map((p) => p.toLowerCase());
    // A CTE name, or (out of the CTE's scope) a table in the statement's
    // default schema, which focus/set sets to the curated one.
    if (parts.length === 1 && ctes.has(parts[0])) {
      return blockedApp(parts[0]) ? `${parts[0]} is not readable from a cohort` : null;
    }
    if (parts.length !== 3 || parts[0] !== cat || parts[1] !== sch) {
      return `only ${catalog}.${schema} tables may be read (got ${t.parts.join(".")})`;
    }
    if (blockedApp(parts[2]) || !CURATED_TABLES.has(parts[2])) return `${t.parts.join(".")} is not readable from a cohort`;
    return null;
  };

  // The relation starting at toks[j]; returns [error, the relation is "(" ].
  const relationAt = (j: number): [string | null, boolean] => {
    const err = checkRelation(toks[j], toks[j + 1]);
    if (err) return [err, false];
    if (lateral) {
      if (isP(toks[j + 1], "(")) return [null, true];
      return ["LATERAL is only allowed before a subquery", false];
    }
    return [null, isP(toks[j], "(")];
  };

  // inFrom[depth]: a FROM list is open at this paren depth (commas add tables).
  const inFrom: boolean[] = [false];
  const fromArg: boolean[] = [false]; // this depth is a FROM_ARG_FUNCTIONS call
  let depth = 0;
  // The previous token put us at a relation position.
  let atRelation = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const relationHere = atRelation;
    atRelation = false;
    if (isP(t, "(")) {
      const fn = word(toks[i - 1]);
      depth++;
      fromArg[depth] = !!fn && FROM_ARG_FUNCTIONS.has(fn);
      inFrom[depth] = false;
      if (relationHere) {
        const first = word(toks[i + 1]);
        if (first && SUBQUERY_START.has(first)) continue; // a subquery
        // A bracketed relation, `FROM (t)` / `FROM (a JOIN b, c)`.
        inFrom[depth] = true;
        const [err, paren] = relationAt(i + 1);
        if (err) return err;
        // `FROM ((...))`, `FROM (LATERAL (...))`: the next "(" is a relation too.
        if (paren) { atRelation = true; if (word(toks[i + 1]) === "lateral") i++; }
      }
      continue;
    }
    if (isP(t, ")")) { inFrom[depth] = false; depth = Math.max(0, depth - 1); continue; }
    if (t.k === "name") {
      if (t.quoted.some((q, k) => q && /[/:\\]/.test(t.parts[k]))) return "file paths are not allowed";
      const fn = t.parts[t.parts.length - 1].toLowerCase();
      if (isP(toks[i + 1], "(")) {
        if (blockedFunction(fn)) return `${fn}() is not allowed`;
        // A qualified call reaches UDFs in other schemas (system.ai.python_exec,
        // ...); unqualified ones resolve to built-ins or the curated schema.
        if (t.parts.length > 1) return `${t.parts.join(".")}() is not allowed`;
      }
      const w = word(t);
      if (w === "from") {
        if (fromArg[depth]) continue;
        // `a IS [NOT] DISTINCT FROM b` compares values.
        const prev = word(toks[i - 1]), prev2 = word(toks[i - 2]), prev3 = word(toks[i - 3]);
        if (prev === "distinct" && (prev2 === "is" || (prev2 === "not" && prev3 === "is"))) continue;
      }
      if (w === "from" || w === "join" || w === "table") {
        if (w === "table" && toks[i + 1]?.k !== "name") continue;
        const [err, paren] = relationAt(i + 1);
        if (err) return err;
        if (paren) { atRelation = true; if (word(toks[i + 1]) === "lateral") i++; }
        if (w !== "table") inFrom[depth] = true;
        continue;
      }
      if (w && CLAUSE_END.has(w)) { inFrom[depth] = false; continue; }
      // LATERAL VIEW comes after every relation of its FROM; its commas list
      // column aliases.
      if (w === "view" && word(toks[i - 1]) === "lateral") { inFrom[depth] = false; continue; }
    }
    if (isP(t, ",") && inFrom[depth]) {
      const [err, paren] = relationAt(i + 1);
      if (err) return err;
      if (paren) { atRelation = true; if (word(toks[i + 1]) === "lateral") i++; }
    }
  }
  return null;
}
