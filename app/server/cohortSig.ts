// Provenance for cohort SQL. /api/focus/set runs a cohort query as the app
// service principal (sp mode), so it only runs SQL this server handed out:
// Genie answers are signed when /api/genie/ask returns them, the signature
// travels with the query (Ask the Map, saved focus groups), and focus/set
// verifies it. Anything else, a hand-written query included, is refused.
//
// The key is derived from the app's OAuth client secret, which every replica
// shares, so signatures survive restarts and replicas. Rotating that secret
// invalidates saved SQL groups (re-ask the question and save it again).
// Without a client secret (local dev on a PAT) the key is random per process.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

let key: Buffer | null = null;
function signingKey(): Buffer {
  if (key) return key;
  const secret = process.env.DATABRICKS_CLIENT_SECRET;
  if (secret) {
    key = createHmac("sha256", secret).update("customer-360 cohort-sql v1").digest();
  } else {
    console.warn("[cohortSig] no DATABRICKS_CLIENT_SECRET: cohort SQL signatures last only for this process");
    key = randomBytes(32);
  }
  return key;
}

/** The query as focus/set runs it: trimmed, without trailing semicolons. */
export function normalizeCohortSql(sql: string): string {
  // A backwards scan, not a regex: /(;\s*)+$/ backtracks quadratically.
  let end = sql.length;
  while (end > 0 && (sql[end - 1] === ";" || /\s/.test(sql[end - 1]))) end--;
  return sql.slice(0, end).trim();
}

function mac(sql: string, catalog: string, schema: string): Buffer {
  return createHmac("sha256", signingKey())
    .update(`${catalog}.${schema}\n${normalizeCohortSql(sql)}`)
    .digest();
}

export function signCohortSql(sql: string, catalog: string, schema: string): string {
  return mac(sql, catalog, schema).toString("base64url");
}

/** A signature's shape: base64url of a SHA-256 MAC. */
export const COHORT_SIG_RE = /^[A-Za-z0-9_-]{43}$/;

export function verifyCohortSql(sql: string, sig: unknown, catalog: string, schema: string): boolean {
  if (typeof sig !== "string" || !COHORT_SIG_RE.test(sig)) return false;
  const want = mac(sql, catalog, schema);
  const got = Buffer.from(sig, "base64url");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** For tests: forget the derived key (the env may have changed). */
export function resetCohortSigKey(): void {
  key = null;
}
