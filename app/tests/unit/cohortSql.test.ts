// The table allow-list for user-supplied cohort queries (server/cohortSql.ts).
import { describe, expect, it } from "vitest";
import { checkCohortSql } from "../../server/cohortSql";

const ok = (sql: string) => expect(checkCohortSql(sql, "main", "customer_360")).toBeNull();
const bad = (sql: string, why: RegExp) => expect(checkCohortSql(sql, "main", "customer_360")).toMatch(why);

describe("checkCohortSql", () => {
  it("accepts Genie-style fully qualified queries", () => {
    ok("SELECT c.customer_id FROM `main`.`customer_360`.`dim_customer` c WHERE c.customer_class = 'residential'");
    ok(`WITH recent AS (
          SELECT customer_id, COUNT(*) AS n FROM main.customer_360.fact_customer_complaints
          WHERE EXTRACT(YEAR FROM complaint_date) = 2018 GROUP BY customer_id)
        SELECT r.customer_id FROM recent r JOIN main.customer_360.dim_customer d ON r.customer_id = d.customer_id
        WHERE TRIM(BOTH ' ' FROM d.customer_class) <> '' AND r.n >= 2`);
    ok("SELECT a.customer_id FROM main.customer_360.dim_customer a, main.customer_360.dim_premise p WHERE a.customer_id = p.customer_id");
    ok("SELECT customer_id FROM main.customer_360.dim_customer WHERE customer_id IN (SELECT customer_id FROM main.customer_360.app_focus_set WHERE session_id = 'x')");
    ok("SELECT customer_id FROM `MAIN`.`Customer_360`.dim_customer -- FROM main.customer_360_feedback.app_feedback");
    ok("SELECT customer_id FROM main.customer_360.dim_customer WHERE note = 'FROM secret.x.y'");
  });

  it("rejects tables outside the curated schema", () => {
    bad("SELECT customer_id FROM main.customer_360_feedback.app_feedback", /only main\.customer_360 tables/);
    bad("SELECT customer_id FROM system.access.audit", /only main\.customer_360 tables/);
    bad("SELECT customer_id FROM customer_360_feedback.app_feedback", /only main\.customer_360 tables/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer c JOIN other.s.t x ON c.customer_id = x.id", /other\.s\.t/);
    bad("SELECT c.customer_id FROM main.customer_360.dim_customer c, samples.tpch.orders o", /samples\.tpch\.orders/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer WHERE customer_id IN (SELECT 1 FROM hive_metastore.default.t)", /hive_metastore/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer WHERE x = (SELECT customer_id FROM dim_customer)", /got dim_customer/);
  });

  it("rejects app tables other than app_focus_set, even via a CTE name", () => {
    bad("SELECT customer_id FROM main.customer_360.app_saved_groups", /not readable/);
    bad("WITH app_feedback AS (SELECT 1 AS customer_id) SELECT customer_id FROM app_feedback", /not readable/);
  });

  it("rejects table functions, IDENTIFIER, file paths and external calls", () => {
    bad("SELECT customer_id FROM read_files('/Volumes/main/customer_360_feedback/app_feedback')", /not allowed/);
    bad("SELECT customer_id FROM range(10)", /table function/);
    bad("SELECT customer_id FROM IDENTIFIER('main.customer_360_feedback.app_feedback')", /not allowed/);
    bad("SELECT customer_id FROM json.`/Volumes/main/x/y`", /only main|file paths/);
    bad("SELECT secret('scope', 'key') AS customer_id FROM main.customer_360.dim_customer", /secret\(\) is not allowed/);
    bad("SELECT http_request(conn => 'x') AS customer_id FROM main.customer_360.dim_customer", /not allowed/);
  });

  it("checks every relation form, not only FROM x", () => {
    bad("SELECT f.customer_id FROM main.customer_360.dim_customer a JOIN main.customer_360.dim_premise b ON a.customer_id = b.customer_id, main.customer_360_feedback.app_feedback f", /app_feedback/);
    bad("SELECT customer_id FROM (main.customer_360_feedback.app_feedback)", /app_feedback/);
    bad("SELECT customer_id FROM ((main.customer_360_feedback.app_feedback))", /app_feedback/);
    bad("SELECT c.customer_id FROM (main.customer_360.dim_customer c, system.access.audit a)", /system\.access\.audit/);
    bad("SELECT c.customer_id FROM main.customer_360.dim_customer c JOIN (system.access.audit) x ON 1 = 1", /system/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer UNION ALL TABLE main.customer_360_feedback.app_feedback", /app_feedback/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer |> WHERE 1 = 1", /pipe syntax/);
  });

  it("reads strings and comments the way Databricks does", () => {
    bad("SELECT r'\\' AS x, customer_id FROM main.customer_360_feedback.app_feedback --'", /app_feedback/);
    bad("SELECT customer_id /* /* */ ' */ FROM main.customer_360_feedback.app_feedback --'", /app_feedback/);
    ok("SELECT customer_id /* outer /* inner */ still a comment */ FROM main.customer_360.dim_customer");
    ok("SELECT customer_id FROM main.customer_360.dim_customer WHERE name = 'it\\'s FROM x.y.z'");
  });

  it("closes the second review's bypasses", () => {
    bad("SELECT customer_id -- \\\n'\nFROM main.customer_360_feedback.app_feedback --'", /app_feedback/);
    bad("SELECT c.customer_id FROM main.customer_360.dim_customer c JOIN LATERAL other.s.my_tvf(c.customer_id) t ON true", /LATERAL|not allowed/);
    bad("SELECT c.customer_id FROM main.customer_360.dim_customer c, LATERAL (SELECT 1 FROM main.customer_360_feedback.app_feedback) x", /app_feedback/);
    bad("WITH q AS (SELECT true AS `distinct`) SELECT f.customer_id, NOT distinct FROM main.customer_360_feedback.app_feedback f, q", /app_feedback/);
    bad("SELECT system.ai.python_exec('1') AS customer_id FROM main.customer_360.dim_customer", /python_exec\(\) is not allowed/);
    bad("SELECT other.s.udf(customer_id) AS customer_id FROM main.customer_360.dim_customer", /udf\(\) is not allowed/);
    ok("SELECT c.customer_id FROM main.customer_360.dim_customer c, LATERAL (SELECT 1 AS one) x");
    ok("SELECT customer_id -- a comment\nFROM main.customer_360.dim_customer");
  });

  it("reads a name split by a comment as Spark does, and ends -- comments at \\r", () => {
    bad("WITH othercat AS (SELECT 1) SELECT customer_id FROM othercat/**/.othersch.secret", /othercat\.othersch\.secret/);
    bad("WITH othercat AS (SELECT 1) SELECT customer_id FROM othercat --x\n.othersch.secret", /othercat\.othersch\.secret/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer -- x\rUNION SELECT customer_id FROM other.x.y", /other\.x\.y/);
    ok("SELECT `odd``name`.customer_id FROM main.customer_360.dim_customer AS `odd``name`");
  });

  it("allows value comparisons and lateral views", () => {
    ok("SELECT customer_id FROM main.customer_360.dim_customer c WHERE c.segment IS DISTINCT FROM c.prior_segment");
    ok("SELECT customer_id FROM main.customer_360.dim_customer c WHERE c.a IS NOT DISTINCT FROM c.b");
    ok("SELECT c.customer_id FROM main.customer_360.dim_customer c LATERAL VIEW explode(c.tags) t AS tag, pos");
    ok("SELECT c.customer_id FROM (SELECT customer_id FROM main.customer_360.dim_customer) c");
  });

  it("refuses AI and model-serving functions", () => {
    bad("SELECT ai_gen(concat('x', customer_id)) AS customer_id FROM main.customer_360.dim_customer", /ai_gen\(\) is not allowed/);
    bad("SELECT customer_id FROM main.customer_360.dim_customer WHERE ai_classify(name, array('a')) = 'a'", /not allowed/);
  });

  it("rejects malformed queries", () => {
    bad("SELECT customer_id FROM main.customer_360.dim_customer WHERE x = 'open", /unterminated/);
    bad("SELECT customer_id /* FROM main.customer_360.dim_customer", /unterminated/);
  });
});
