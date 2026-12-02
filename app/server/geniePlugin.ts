// "Ask the Map" — a custom AppKit plugin exposing POST /api/genie/ask.
//
// It proxies the Databricks Genie Conversation API: each call either starts a
// conversation or continues one (multi-turn, so "of those customers…" narrows
// the prior answer), waits for the answer, and returns the `customer_id`s in
// the result. The Executive map intersects those ids with the customer dots it
// already holds to render the narrowed population.
//
// Auth: runs as the app's service principal — resolveToken() in ./dbx PREFERS
// the SP's `all-apis` OAuth token (which the Genie API requires) and only falls
// back to the forwarded user token, so map reads are SP-scoped. In local dev
// there's no SP or forwarded header — set DATABRICKS_HOST + DATABRICKS_TOKEN
// (e.g. `databricks auth token`) when running `npm run dev`.

import type { GenieLogic } from "../client/src/genieTypes";
import { Plugin, toPlugin, type IAppRouter, type PluginManifest } from "@databricks/appkit";
import type { Request, Response } from "express";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sendJson } from "./compressJson";
import { signCohortSql } from "./cohortSig";
import { FOCUS_SQL_MAX } from "../client/src/focusLimits";
import { resolveHost, resolveToken, runStatement, resolveCatalog, resolveSchema, sleep } from "./dbx";
import { limitPerActor, publicError, QUESTION_MAX, scopedSessionId } from "./routeGuards";

// Poll every 1 s, backing off to 5 s (Genie's guidance is 1–5 s with
// backoff). Answers usually land in 10–40 s. The wait stays under the Apps
// proxy's request limit, so the app's own timeout message is what shows.
const POLL_INTERVAL_MS = 1000;
const POLL_INTERVAL_MAX_MS = 5000;
const POLL_TIMEOUT_MS = 100_000;
// Genie ids (conversation, message, attachment) are hex; inlined into paths.
const GENIE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Polling gave up; the conversation (and its still-running message) stay usable.
class GenieTimeout extends Error {
  constructor(readonly conversationId?: string) { super("Genie timed out"); }
}
const GENIE_ROW_CAP = 5000; // Genie's default query-result cap

// Hard cap on a client-supplied /points `limit` — keep in sync with
// POINTS_LIMIT in client/src/mapConstants.ts (the client requests this flat
// limit at every zoom). Sized to stay comfortably under the Statement
// Execution API's ~25 MiB INLINE disposition ceiling.
const POINTS_HARD_CAP = 35000;

// ── Reusing the analytics .sql files on the warehouse-direct path ──────────
// The exec_map_cells / exec_map_program_cells choropleth queries are also
// registered with AppKit's analytics() plugin, but that SSE transport caps a
// response at ~1 MB (see dbx.ts). At fine H3 resolution a viewport can hold
// 20k+ cells (several MB), so the analytics path silently truncates and the
// map keeps showing the last coarse grid. We instead run the SAME .sql files
// here via the Statement Execution API (no cap), inlining the :params after
// sanitizing them. The files live in config/queries/ and are copied into the
// deploy tree (see scripts/stage-deploy.sh). Their {{catalog}}/{{schema}}
// tokens are already substituted on disk at container startup by the app.yml
// launch command, so only the :params remain to fill here.
const QUERY_CACHE = new Map<string, string>();
const schema = resolveSchema();
export function loadQuery(name: string): string {
  let sql = QUERY_CACHE.get(name);
  if (sql === undefined) {
    // In obo mode app.yaml renames every query file to <key>.obo.sql (that is
    // how AppKit's analytics plugin picks the viewer lane); read either name.
    const dir = join(process.cwd(), "config", "queries");
    const obo = join(dir, `${name}.obo.sql`);
    sql = readFileSync(existsSync(obo) ? obo : join(dir, `${name}.sql`), "utf8");
    QUERY_CACHE.set(name, sql);
  }
  return sql;
}

// SQL single-quoted string literal. Backslashes are doubled first: Databricks
// SQL reads `\'` as an escaped quote, so quote-doubling alone can be undone.
export function sqlStr(v: string): string {
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

// Replace each `:name` placeholder (word-boundary terminated, so `:east` never
// matches inside another token) with an already-built, already-sanitized raw
// SQL fragment.
function fillParams(sql: string, raws: Record<string, string>): string {
  let out = sql;
  for (const [name, raw] of Object.entries(raws)) {
    // A replacer function, so `$&` / `$'` in a raw value stay literal.
    out = out.replace(new RegExp(`:${name}\\b`, "g"), () => raw);
  }
  return out;
}

// Filter comma-lists are inlined as string literals inside split(...) / equality
// checks; allow only the characters those tokens can legitimately contain.
function sanitizeFilterList(s?: string): string {
  return (s ?? "").replace(/[^A-Za-z0-9 ,_-]/g, "");
}

class GeniePlugin extends Plugin {
  static manifest = {
    name: "genie",
    displayName: "Ask the Map",
    description: "Genie conversation, map cells and points routes.",
    resources: { required: [], optional: [] },
  } satisfies PluginManifest<"genie">;

  name = "genie";

  injectRoutes(router: IAppRouter): void {
    // Per-actor limits: an ask runs a Genie conversation plus an enrichment
    // statement; the map routes each run one or more warehouse statements.
    // Each map route has its own budget: one camera settle can call several.
    router.use("/ask", limitPerActor(20));
    for (const route of ["/points", "/cells", "/program-cells", "/active-outage-cells", "/active-outage-points", "/group"]) {
      router.use(route, limitPerActor(240));
    }
    router.post("/ask", async (req: Request, res: Response) => {
      try {
        const { question, conversationId, sessionId: clientSessionId } = (req.body ?? {}) as {
          question?: string;
          conversationId?: string;
          sessionId?: string;
          // false: Genie already has this focus cohort from an earlier message.
          includeFocus?: boolean;
          // The cohort sent earlier in this conversation no longer applies.
          focusCleared?: boolean;
        };
        if (!question || typeof question !== "string") {
          res.status(400).json({ error: "Missing 'question'." });
          return;
        }
        if (question.length > QUESTION_MAX) {
          res.status(400).json({ error: `Questions are limited to ${QUESTION_MAX} characters.` });
          return;
        }
        // The focus group (if active) is prepended as a labeled segment Genie
        // defaults to, but can compare against or step outside of when the
        // question says so.
        const catalog = resolveCatalog();
        // A new conversation always gets the cohort; a follow-up only when it
        // changed (Genie keeps the earlier message's context).
        const sessionId = scopedSessionId(req, clientSessionId);
        const focusContext = buildFocusContext(catalog, sessionId);
        const askQuestion =
          (req.body?.includeFocus === false ? "" : focusContext) +
          (req.body?.focusCleared && !sessionId ? FOCUS_CLEARED_NOTE : "") + question;
        const questionIfNew = focusContext + question;
        const spaceId = process.env.DATABRICKS_GENIE_SPACE_ID;
        if (!spaceId) {
          res.status(500).json({ error: "DATABRICKS_GENIE_SPACE_ID is not configured." });
          return;
        }
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({
            error: "Workspace auth unavailable. In local dev set DATABRICKS_HOST and DATABRICKS_TOKEN.",
          });
          return;
        }
        const result = await askGenie({ host, token, spaceId, question: askQuestion, questionIfNew, conversationId });
        // Enrich the matched ids with positions + attributes here (the route
        // has no AppKit param/event size caps), so the client can render dots
        // without shipping the whole territory or a giant id parameter.
        if (result.customerIds.length > 0) {
          const warehouseId = process.env.DATABRICKS_WAREHOUSE_ID;
          const catalog = resolveCatalog();
          result.customers = await enrichCustomers({ host, token, warehouseId, catalog, ids: result.customerIds });
        }
        res.json(result);
      } catch (e) {
        if (e instanceof GenieTimeout) {
          res.status(504).json({ error: "Genie is still working on this. Try again in a minute, or ask a narrower question.", conversationId: e.conversationId });
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/ask] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });

    // Genie's own chart for an answer, as a PNG (download-visualization).
    // Same identity that asked, so it can read the conversation.
    router.get("/viz/:conversationId/:messageId/:attachmentId", async (req: Request, res: Response) => {
      try {
        const { conversationId, messageId, attachmentId } = req.params;
        if (![conversationId, messageId, attachmentId].every((v) => GENIE_ID_RE.test(String(v)))) {
          res.status(400).json({ error: "Invalid ids." });
          return;
        }
        const spaceId = process.env.DATABRICKS_GENIE_SPACE_ID;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!spaceId || !host || !token) { res.status(500).json({ error: "Genie is not configured." }); return; }
        const r = await fetch(
          `${host}/api/2.0/genie/spaces/${spaceId}/conversations/${conversationId}/messages/${messageId}/attachments/${attachmentId}/download-visualization`,
          { headers: { Authorization: `Bearer ${token}` } });
        if (!r.ok) { res.status(r.status === 404 ? 404 : 502).json({ error: "Chart unavailable." }); return; }
        // Always a PNG, never the upstream type (nosniff is set app-wide).
        res.setHeader("Content-Type", "image/png");
        // A message's chart doesn't change.
        res.setHeader("Cache-Control", "private, max-age=86400");
        res.send(Buffer.from(await r.arrayBuffer()));
      } catch (e) {
        console.error("[genie/viz] error:", e instanceof Error ? e.message : String(e));
        if (!res.headersSent) res.status(502).json({ error: "Chart unavailable." });
      }
    });

    // Thumbs up / down on an answer, stored on the Genie message (the space's
    // monitoring and benchmarks read it).
    router.post("/feedback", async (req: Request, res: Response) => {
      try {
        const { conversationId, messageId, rating, comment } = (req.body ?? {}) as Record<string, unknown>;
        if (!GENIE_ID_RE.test(String(conversationId)) || !GENIE_ID_RE.test(String(messageId))
          || !["POSITIVE", "NEGATIVE", "NONE"].includes(String(rating))
          || (comment !== undefined && (typeof comment !== "string" || comment.length > 2000))) {
          res.status(400).json({ error: "Invalid feedback." });
          return;
        }
        const spaceId = process.env.DATABRICKS_GENIE_SPACE_ID;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!spaceId || !host || !token) { res.status(500).json({ error: "Genie is not configured." }); return; }
        const r = await fetch(
          `${host}/api/2.0/genie/spaces/${spaceId}/conversations/${conversationId}/messages/${messageId}/feedback`,
          { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ rating, ...(comment ? { comment } : {}) }) });
        if (!r.ok) {
          console.error("[genie/feedback]", r.status, (await r.text()).slice(0, 300));
          res.status(502).json({ error: "Couldn't send feedback to Genie." });
          return;
        }
        res.status(204).end();
      } catch (e) {
        console.error("[genie/feedback] error:", e instanceof Error ? e.message : String(e));
        res.status(502).json({ error: "Couldn't send feedback to Genie." });
      }
    });

    // Viewport customer points, straight from the warehouse (no 1 MB cap).
    router.post("/points", async (req: Request, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({ error: "Workspace auth unavailable." });
          return;
        }
        const { customers, total, sampled } = await fetchMapPoints({
          host, token,
          warehouseId: process.env.DATABRICKS_WAREHOUSE_ID,
          catalog: resolveCatalog(),
          south: Number(b.south), north: Number(b.north),
          west: Number(b.west), east: Number(b.east),
          customerClasses: b.customerClasses as string | undefined,
          usageBands: b.usageBands as string | undefined,
          engagementTiers: b.engagementTiers as string | undefined,
          issueFlags: b.issueFlags as string | undefined,
          complaintTheme: b.complaint_theme as string | undefined,
          programId: b.program_id as string | undefined,
          sessionId: scopedSessionId(req, b.sessionId),
          limit: Number(b.limit) || 35000,
          sample: b.sample === "uniform" ? "uniform" : "attention",
        });
        await sendJson(req, res, { customers, count: customers.length, total, sampled });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/points] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });

    // Choropleth cells for the viewport — warehouse-direct so fine resolutions
    // (20k+ cells) aren't truncated by AppKit's ~1 MB analytics cap.
    router.post("/cells", async (req: Request, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({ error: "Workspace auth unavailable." });
          return;
        }
        const cells = await fetchMapCells({
          host, token,
          warehouseId: process.env.DATABRICKS_WAREHOUSE_ID,
          resolution: Number(b.resolution),
          south: Number(b.south), north: Number(b.north),
          west: Number(b.west), east: Number(b.east),
          customerClasses: b.customerClasses as string | undefined,
          usageBands: b.usageBands as string | undefined,
          engagementTiers: b.engagementTiers as string | undefined,
          issueFlags: b.issueFlags as string | undefined,
          complaintTheme: b.complaint_theme as string | undefined,
          sessionId: scopedSessionId(req, b.sessionId),
          grain: b.grain as string | undefined,
        });
        await sendJson(req, res, { cells, count: cells.length });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/cells] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });

    // Program-layer choropleth cells (enrollment / underserved) — same cap-free
    // path as /cells, with a program_id.
    router.post("/program-cells", async (req: Request, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({ error: "Workspace auth unavailable." });
          return;
        }
        const cells = await fetchMapProgramCells({
          host, token,
          warehouseId: process.env.DATABRICKS_WAREHOUSE_ID,
          programId: String(b.program_id ?? ""),
          resolution: Number(b.resolution),
          south: Number(b.south), north: Number(b.north),
          west: Number(b.west), east: Number(b.east),
          customerClasses: b.customerClasses as string | undefined,
          usageBands: b.usageBands as string | undefined,
          engagementTiers: b.engagementTiers as string | undefined,
          issueFlags: b.issueFlags as string | undefined,
          grain: b.grain as string | undefined,
        });
        await sendJson(req, res, { cells, count: cells.length });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/program-cells] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });

    // Active outages (live) layer — per-H3-cell "% currently out" choropleth.
    // Warehouse-direct, same cap reasoning as /cells.
    router.post("/active-outage-cells", async (req: Request, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({ error: "Workspace auth unavailable." });
          return;
        }
        const cells = await fetchActiveOutageCells({
          host, token,
          warehouseId: process.env.DATABRICKS_WAREHOUSE_ID,
          resolution: Number(b.resolution),
          south: Number(b.south), north: Number(b.north),
          west: Number(b.west), east: Number(b.east),
        });
        await sendJson(req, res, { cells, count: cells.length });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/active-outage-cells] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });

    // Active outages (live) layer — currently-out customer dots for the viewport.
    router.post("/active-outage-points", async (req: Request, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({ error: "Workspace auth unavailable." });
          return;
        }
        const points = await fetchActiveOutagePoints({
          host, token,
          warehouseId: process.env.DATABRICKS_WAREHOUSE_ID,
          south: Number(b.south), north: Number(b.north),
          west: Number(b.west), east: Number(b.east),
        });
        await sendJson(req, res, { points, count: points.length });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/active-outage-points] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });

    // Focus-group analytics: counts, issue mix, segment mix, demographics,
    // property + load for the right rail. Driven by a session cohort
    // ({ sessionId } — any focus group, since hex/draw/attributes/words all
    // materialize into focus_set), an exact account-number set, a viewport box,
    // or — with an empty body — the whole territory (the default focus group).
    // Hits the warehouse directly (no AppKit size cap).
    router.post("/group", async (req: Request, res: Response) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const host = resolveHost();
        const token = await resolveToken(req, host);
        if (!host || !token) {
          res.status(500).json({ error: "Workspace auth unavailable." });
          return;
        }
        const analytics = await fetchGroupAnalytics({
          host, token,
          warehouseId: process.env.DATABRICKS_WAREHOUSE_ID,
          catalog: resolveCatalog(),
          sessionId: scopedSessionId(req, b.sessionId),
          accountNumbers: Array.isArray(b.accountNumbers) ? (b.accountNumbers as unknown[]).map(String) : undefined,
          bounds: b.south != null ? {
            south: Number(b.south), north: Number(b.north),
            west: Number(b.west), east: Number(b.east),
          } : undefined,
          customerClasses: b.customerClasses as string | undefined,
          usageBands: b.usageBands as string | undefined,
          engagementTiers: b.engagementTiers as string | undefined,
          issueFlags: b.issueFlags as string | undefined,
          complaintTheme: b.complaintTheme as string | undefined,
        });
        res.json(analytics);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[genie/group] error:", msg);
        res.status(500).json({ error: publicError(e) });
      }
    });
  }

  getEndpoints() {
    return {
      ask: "/api/genie/ask", points: "/api/genie/points", group: "/api/genie/group",
      viz: "/api/genie/viz", feedback: "/api/genie/feedback",
      cells: "/api/genie/cells", programCells: "/api/genie/program-cells",
      activeOutageCells: "/api/genie/active-outage-cells",
      activeOutagePoints: "/api/genie/active-outage-points",
    };
  }
}

interface AskResult {
  conversationId?: string;
  messageId?: string;
  status: string;
  label: string;
  customerIds: string[];
  customers?: Record<string, unknown>[];
  count: number;
  totalRowCount: number;
  truncated: boolean;
  hasCustomerId: boolean;
  text?: string;
  sql?: string;
  sqlSig?: string;
  // Result table (capped) so analytical / aggregate answers without a
  // customer_id column (e.g. "what are they complaining about") can still be
  // shown instead of being treated as an error.
  columns?: string[];
  rows?: (string | null)[][];
  // How Genie answered: its explanation, steps and tables (the query
  // attachment's thoughts), the SQL's row count, and the statement.
  logic?: GenieLogic;
  // Genie's chart for this answer (download-visualization), if it made one.
  vizAttachmentId?: string;
  suggestedQuestions?: string[];
  // The conversation id sent was gone, so this answer started a new one.
  restarted?: boolean;
}


// The query attachment's parts the app shows under "How Genie got this".
export type { GenieLogic };
export function genieLogic(q: any): GenieLogic {
  const thoughts: any[] = Array.isArray(q?.thoughts) ? q.thoughts : [];
  const thought = (t: string) => thoughts.find((x) => x?.thought_type === t)?.content as string | undefined;
  const sourcing = thought("THOUGHT_TYPE_DATA_SOURCING");
  const tables = sourcing
    ? sourcing.split("\n").map((l) => l.replace(/^\s*[-*]\s*/, "").trim()).filter((l) => /^[\w.`-]+$/.test(l))
    : undefined;
  const meta = q?.query_result_metadata ?? {};
  return {
    description: q?.description ?? thought("THOUGHT_TYPE_DESCRIPTION"),
    steps: thought("THOUGHT_TYPE_STEPS"),
    tables: tables && tables.length ? tables : undefined,
    sql: q?.query,
    rowCount: typeof meta.row_count === "number" ? meta.row_count : undefined,
    truncated: typeof meta.is_truncated === "boolean" ? meta.is_truncated : undefined,
    statementId: q?.statement_id,
  };
}

// Sent once after a cohort that Genie was told about is cleared.
const FOCUS_CLEARED_NOTE = "[The focus cohort from earlier in this conversation no longer applies; answer across all customers unless the question says otherwise.]\n\n";

// Columns every customer-point query returns (dots + tooltip + selection
// panel). Assumes aliases a = dim_account, c = dim_customer, h3 = dim_premise_h3.
// The dot identity is the human account_number (the deep-link key); customer_id
// is carried so "Ask the map" can match Genie's returned customer set AND so the
// client can light every premise of a multi-site customer (their per-site
// accounts share one customer_id). CAST AS STRING is REQUIRED: customer_id is a
// 19-digit xxhash64 BIGINT ("LONG"), which runStatement would otherwise
// Number()-coerce and round — lossy, and distinct ids could collide as doubles.
// Keeping it a string preserves the id exactly and matches PointRow.customer_id.
// Per-customer "attention" score — the dot sort + sample ranking. Single source
// of truth, reused wherever a query needs it (assumes alias c = dim_customer).
const ATTENTION_SCORE = `CASE WHEN c.payment_stressed_flag THEN 4 ELSE 0 END
         + CASE WHEN c.churn_risk_band = 'high' THEN 3 ELSE 0 END
         + LEAST(c.recent_complaint_count_90d, 5)
         + CASE WHEN c.recent_outage_minutes_90d >= 180 THEN 2 ELSE 0 END
         + CASE WHEN c.critical_care_flag THEN 2 ELSE 0 END`;

const POINT_COLS = `a.account_number, h3.premise_number, CAST(c.customer_id AS STRING) AS customer_id, h3.latitude, h3.longitude, c.customer_class, c.usage_band,
       c.engagement_tier, c.payment_stressed_flag, c.high_user_flag, c.churn_risk_band,
       c.critical_care_flag, c.liheap_eligible, c.recent_complaint_count_90d,
       c.recent_outage_minutes_90d, c.digital_adoption_score,
       ROUND(100 * cr.p_complaint_30d, 1) AS complaint_risk_pct,
       cr.risk_tier AS complaint_risk_tier,
       cr.top_category AS complaint_risk_category,
       COALESCE(pcc.n_complaints, 0) AS premise_complaint_count_90d,
       ( ${ATTENTION_SCORE} ) AS attention_score`;

// Complaints in the 90-day window pinned to each premise (premise_id resolved),
// keyed by premise_id. The premise-grain counterpart of
// dim_customer.recent_complaint_count_90d: what the Premise inspector lists and
// what the premise-grain complaint layer counts.
// `theme` (already sanitized to [A-Za-z0-9_]) narrows it to one sub_category,
// as the complaint layer does when a theme is selected.
const PREMISE_COMPLAINTS_90D = (cc: string, theme?: string) => `
      SELECT fc.premise_id, COUNT(*) AS n_complaints
      FROM ${cc}.fact_customer_complaints fc
      CROSS JOIN ${cc}.curated_demo_config cfg
      WHERE fc.premise_id IS NOT NULL
        AND fc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date${theme ? `
        AND fc.sub_category = '${theme}'` : ""}
      GROUP BY fc.premise_id`;

// Every statement that selects POINT_COLS must include these joins: the
// predicted 30-day complaint risk (ml_complaint_predictor, latest cycle per
// customer) and the premise's pinned complaint count. LEFT JOINs so unscored
// customers and complaint-free premises still render as dots.
const POINT_JOINS = (catalog: string, schema: string, theme?: string) =>
  `\n    LEFT JOIN ${catalog}.${schema}.ml_complaint_risk_scores cr ON cr.customer_id = c.customer_id` +
  `\n    LEFT JOIN (${PREMISE_COMPLAINTS_90D(`${catalog}.${schema}`, theme)}) pcc ON pcc.premise_id = h3.premise_id`;

// Genie session keys are uuid-ish; only inline safe chars into the preamble SQL.
const FOCUS_SESSION_RE = /^[A-Za-z0-9_-]+$/;

// Build a preamble describing the active focus cohort as a LABELED SEGMENT (not
// a hard filter), so a single conversation can default to the cohort yet still
// compare it against the territory or step outside it — driven entirely by the
// question's own wording (no UI scope mode). Returns "" when no cohort is set.
// The cohort is reached via the app schema's app_focus_set for this session_id,
// so Genie (running on the SQL warehouse) joins to exactly this session's customers.
function buildFocusContext(
  catalog: string,
  sessionId: string | undefined,
): string {
  if (!sessionId || !FOCUS_SESSION_RE.test(sessionId)) return "";
  const ref =
    `a focus cohort defined as the premises in \`${catalog}.${schema}.app_focus_set\` ` +
    `where \`session_id = '${sessionId}'\` (join focus_set.customer_id = dim_customer.customer_id; ` +
    `when \`focus_set.premise_id\` is not null, also join ` +
    `\`focus_set.premise_id = bridge_account_premise.premise_id\` — a spatial hex/box selection ` +
    `covers only that premise, not the customer's other premises)`;
  const directive =
    `There is ${ref}.\n` +
    `- "these" / "the cohort" / "this group" / "them" → restrict to the cohort (join on customer_id).\n` +
    `- "compare" / "vs territory" / "overall" / "baseline" → contrast the cohort against all ` +
    `customers, labeling both segments.\n` +
    `- a question that names a different population (or explicitly asks to ignore the ` +
    `focus) → answer at that scope instead.\n` +
    `- otherwise default to restricting to the cohort.`;
  return `[FOCUS COHORT — ${directive}]\n\n`;
}

// Sanitize a comma list to safe tokens (defends the inlined SQL below).
function sanitizeList(s: string | undefined): string[] {
  if (!s) return [];
  return s.split(",").map((t) => t.trim()).filter((t) => /^[A-Za-z0-9_ -]+$/.test(t));
}

// Build the shared multi-dim filter predicate (matches exec_map_cells.sql / filters.tsx).
// Exported so the focus plugin can turn the same attribute filters into a
// cohort-defining query. Returns a leading " AND …" (or "") for appending.
export function buildFilterSql(f: { customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string }): string {
  const clauses: string[] = [];
  const classes = sanitizeList(f.customerClasses);
  if (classes.length) clauses.push(`c.customer_class IN (${classes.map((v) => `'${v}'`).join(",")})`);
  const usage = sanitizeList(f.usageBands);
  if (usage.length) clauses.push(`c.usage_band IN (${usage.map((v) => `'${v}'`).join(",")})`);
  const eng = sanitizeList(f.engagementTiers);
  if (eng.length) clauses.push(`c.engagement_tier IN (${eng.map((v) => `'${v}'`).join(",")})`);
  const flags = sanitizeList(f.issueFlags);
  if (flags.length) {
    const fc: string[] = [];
    if (flags.includes("payment_stress")) fc.push("c.payment_stressed_flag");
    if (flags.includes("critical_care")) fc.push("c.critical_care_flag");
    if (flags.includes("churn_high")) fc.push("c.churn_risk_band = 'high'");
    if (flags.includes("frequent_outages")) fc.push("c.recent_outage_minutes_90d >= 180");
    if (flags.includes("liheap")) fc.push("c.liheap_eligible");
    if (flags.includes("high_complaints")) fc.push("c.recent_complaint_count_90d >= 2");
    if (fc.length) clauses.push(`(${fc.join(" OR ")})`);
  }
  return clauses.length ? " AND " + clauses.join(" AND ") : "";
}

// Per-program adoption columns for the map's program-adoption lens. When a
// program is selected the dots are colored binary (enrolled / not) rather than
// by a metric gradient, and cross-referenced against the DER signal the
// program targets (EV / heat pump / smart thermostat / solar — detected from
// the DER-adoption data fed by AMI), so the map can surface discrepancies:
//   is_enrolled — actively enrolled or completed in this program (customer-grain:
//                 enrollment is a customer relationship, not a per-site install)
//   has_der     — THIS premise has the DER device the program is about (the
//                 "detected" signal). Premise-grain — DER is a physical install
//                 on the premise, so a multi-site customer only lights up the
//                 dots for the sites that actually have the device, matching the
//                 CSR right rail. Always false when the program has no DER mapping.
function buildProgramAdoption(catalog: string, programId: string): {
  cte: string; cols: string; joins: string;
} {
  const cte = `
    WITH prog AS (
      SELECT program_id,
        CASE
          WHEN program_id IN ('PRG-EV-CHARGER','PRG-TOU-EV') OR program_name ILIKE '%EV%'         THEN 'EV'
          WHEN program_id IN ('PRG-HP-REBATE','PRG-HPWH')    OR program_name ILIKE '%heat pump%'  THEN 'HEAT_PUMP'
          WHEN program_id IN ('PRG-SMART-TSTAT','PRG-BYOT')  OR program_name ILIKE '%thermostat%' THEN 'SMART_TSTAT'
          WHEN program_name ILIKE '%solar%' OR program_name ILIKE '%PV%'                          THEN 'PV'
          ELSE NULL
        END AS der_device_type
      FROM ${catalog}.${schema}.dim_program
      WHERE program_id = '${programId}'
    ),
    enr AS (
      SELECT DISTINCT customer_id
      FROM ${catalog}.${schema}.fact_program_enrollment
      WHERE program_id = '${programId}' AND enrollment_status IN ('active', 'completed')
    ),
    det AS (
      SELECT DISTINCT d.premise_id
      FROM ${catalog}.${schema}.fact_der_adoption d
      JOIN prog p ON d.device_type = p.der_device_type
    )`;
  const cols = `,\n           (enr.customer_id IS NOT NULL) AS is_enrolled,\n           (det.premise_id IS NOT NULL) AS has_der`;
  const joins = `\n    LEFT JOIN enr ON enr.customer_id = c.customer_id\n    LEFT JOIN det ON det.premise_id = b.premise_id`;
  return { cte, cols, joins };
}

// Customer points within a viewport, fetched straight from the warehouse so
// there's no 1 MB cap — the map can show the full local population, not a cap.
// Returns the true in-viewport `total` (pre-LIMIT, via a windowed COUNT(*)
// piggybacked on the main query — one round trip) alongside the returned
// `customers`, so the client can tell the user when it's looking at a sample
// rather than silently truncating.
async function fetchMapPoints(args: {
  host: string; token: string; warehouseId?: string; catalog: string;
  south: number; north: number; west: number; east: number;
  customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string;
  complaintTheme?: string;
  programId?: string;
  sessionId?: string;
  limit: number;
  // "attention" (default) ranks by attention_score — the right bias for an
  // exec triage view. "uniform" is a deterministic spatial hash sample, for
  // when the caller is rendering a wide-area DENSITY view (forced dots at
  // low zoom) where an attention-ranked top-N would look like attention
  // clusters, not population.
  sample?: "attention" | "uniform";
}): Promise<{ customers: Record<string, unknown>[]; total: number; sampled: boolean }> {
  const { host, token, warehouseId, catalog } = args;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set.");
  if (![args.south, args.north, args.west, args.east].every((n) => Number.isFinite(n))) {
    throw new Error("Invalid bounds.");
  }
  const lim = Math.min(Math.max(1, Math.floor(args.limit) || 0), POINTS_HARD_CAP);
  // Program-adoption lens: only when a valid program id is supplied.
  const pid = args.programId && /^[A-Za-z0-9_-]+$/.test(args.programId) ? args.programId : undefined;
  const prog = pid ? buildProgramAdoption(catalog, pid) : { cte: "", cols: "", joins: "" };
  // Focus-set membership: when a session is supplied, LEFT JOIN the session's
  // cohort so each dot carries `in_focus` (server-side — no id list crosses the
  // wire, so it scales to tens of thousands of points). The client dims dots
  // that are not in_focus when a cohort is active.
  const sid = args.sessionId && /^[A-Za-z0-9_-]+$/.test(args.sessionId) ? args.sessionId : undefined;
  const focusCol = sid ? `,\n           (fs.customer_id IS NOT NULL) AS in_focus` : "";
  const focusJoin = sid
    ? `\n    LEFT JOIN ${catalog}.${schema}.app_focus_set fs ON fs.customer_id = c.customer_id AND fs.session_id = '${sid}'` +
      `\n      AND (fs.premise_id IS NULL OR fs.premise_id = b.premise_id)`
    : "";
  // Complaint-theme focus: filter the dots to customers with a complaint of the
  // selected sub-category, mirroring exec_map_cells so dots + cells agree.
  const theme = args.complaintTheme && /^[A-Za-z0-9_]+$/.test(args.complaintTheme) ? args.complaintTheme : undefined;
  const themeClause = theme
    ? ` AND EXISTS (SELECT 1 FROM ${catalog}.${schema}.fact_customer_complaints cc CROSS JOIN ${catalog}.${schema}.curated_demo_config cfg WHERE cc.customer_id = c.customer_id AND cc.sub_category = '${theme}' AND cc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date)`
    : "";
  const uniform = args.sample === "uniform";
  // Deterministic on account_number (stable across pans at the same density,
  // spatially uniform → honest density) — bucket sized off the SAME
  // windowed total_count every row already carries, so this needs no
  // separate round trip to learn the total first.
  const sampleClause = uniform
    ? `pmod(hash(account_number), GREATEST(1, CEIL(total_count / ${lim}))) = 0`
    : "1=1";
  const orderByClause = uniform ? "account_number" : "attention_score DESC, account_number";
  // One dot per occupied premise = the current billing link (bridge is_current)
  // → its account (identity) and the customer's profile (signals). `candidates`
  // is every in-viewport match (pre-LIMIT); `counted` attaches the true total
  // to every row via a window function so LIMIT can truncate the OUTPUT while
  // the caller still learns how many rows existed before truncation.
  const withPrefix = prog.cte ? `${prog.cte},\n` : "WITH ";
  const statement = `${withPrefix}candidates AS (
    SELECT ${POINT_COLS}${prog.cols}${focusCol}
    FROM ${catalog}.${schema}.dim_premise_h3 h3
    JOIN ${catalog}.${schema}.bridge_account_premise b ON b.premise_id = h3.premise_id AND b.is_current
    JOIN ${catalog}.${schema}.dim_account a ON a.account_id = b.account_id
    JOIN ${catalog}.${schema}.dim_customer c ON c.customer_id = b.customer_id${POINT_JOINS(catalog, schema, theme)}${prog.joins}${focusJoin}
    WHERE h3.latitude  BETWEEN ${args.south} AND ${args.north}
      AND h3.longitude BETWEEN ${args.west} AND ${args.east}${buildFilterSql(args)}${themeClause}
  ),
  counted AS (
    SELECT *, COUNT(*) OVER () AS total_count FROM candidates
  )
  SELECT * FROM counted
  WHERE ${sampleClause}
  ORDER BY ${orderByClause}
  LIMIT ${lim}`;
  const rows = await runStatement(host, token, warehouseId, statement);
  const total = rows.length > 0 ? Number(rows[0].total_count) || rows.length : 0;
  const customers = rows.map(({ total_count, ...rest }) => rest);
  return { customers, total, sampled: total > customers.length };
}

// Shared bound/resolution prep + the common :param raws for the two choropleth
// queries. Bounds are inlined raw (the SQL only ever wraps them in
// CAST(... AS DOUBLE), so a finite number is safe unquoted).
function cellParamRaws(args: {
  resolution: number;
  south: number; north: number; west: number; east: number;
  customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string;
}): Record<string, string> {
  if (![args.south, args.north, args.west, args.east].every((n) => Number.isFinite(n))) {
    throw new Error("Invalid bounds.");
  }
  const res = Math.min(9, Math.max(5, Math.floor(args.resolution) || 7));
  return {
    resolution: String(res),
    south: String(args.south), north: String(args.north),
    west: String(args.west), east: String(args.east),
    customer_classes: sqlStr(sanitizeFilterList(args.customerClasses)),
    usage_bands:      sqlStr(sanitizeFilterList(args.usageBands)),
    engagement_tiers: sqlStr(sanitizeFilterList(args.engagementTiers)),
    issue_flags:      sqlStr(sanitizeFilterList(args.issueFlags)),
  };
}

// Per-H3-cell choropleth metrics for the viewport — same query AppKit's
// analytics path runs, but warehouse-direct so fine resolutions (20k+ cells)
// aren't truncated by the ~1 MB SSE cap.
async function fetchMapCells(args: {
  host: string; token: string; warehouseId?: string;
  resolution: number;
  south: number; north: number; west: number; east: number;
  customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string;
  complaintTheme?: string;
  sessionId?: string;
  grain?: string;
}): Promise<Record<string, unknown>[]> {
  const { host, token, warehouseId } = args;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set.");
  const raws = cellParamRaws(args);
  raws.complaint_theme = sqlStr((args.complaintTheme ?? "").replace(/[^A-Za-z0-9_]/g, ""));
  raws.session_id = sqlStr(args.sessionId && /^[A-Za-z0-9_-]+$/.test(args.sessionId) ? args.sessionId : "");
  raws.grain = sqlStr(["premise", "customer", "owner"].includes(args.grain ?? "") ? (args.grain ?? "customer") : "customer");
  return runStatement(host, token, warehouseId, fillParams(loadQuery("exec_map_cells"), raws));
}

// Per-cell metrics for a single program (enrollment / underserved layers).
async function fetchMapProgramCells(args: {
  host: string; token: string; warehouseId?: string;
  programId: string;
  resolution: number;
  south: number; north: number; west: number; east: number;
  customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string;
  grain?: string;
}): Promise<Record<string, unknown>[]> {
  const { host, token, warehouseId } = args;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set.");
  if (!/^[A-Za-z0-9_-]+$/.test(args.programId)) throw new Error("Invalid program_id.");
  const raws = cellParamRaws(args);
  raws.program_id = sqlStr(args.programId);
  raws.grain = sqlStr(["premise", "customer", "owner"].includes(args.grain ?? "") ? (args.grain ?? "customer") : "customer");
  return runStatement(host, token, warehouseId, fillParams(loadQuery("exec_map_program_cells"), raws));
}

// Per-H3-cell "currently out of power" metrics for the Active outages (live)
// layer. Warehouse-direct (same cap reasoning as fetchMapCells).
async function fetchActiveOutageCells(args: {
  host: string; token: string; warehouseId?: string;
  resolution: number;
  south: number; north: number; west: number; east: number;
}): Promise<Record<string, unknown>[]> {
  const { host, token, warehouseId } = args;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set.");
  const raws = cellParamRaws(args);
  return runStatement(host, token, warehouseId, fillParams(loadQuery("exec_map_active_outage_cells"), raws));
}

// Currently-out customer dots for the viewport (Active outages layer).
async function fetchActiveOutagePoints(args: {
  host: string; token: string; warehouseId?: string;
  south: number; north: number; west: number; east: number;
}): Promise<Record<string, unknown>[]> {
  const { host, token, warehouseId } = args;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set.");
  if (![args.south, args.north, args.west, args.east].every((n) => Number.isFinite(n))) {
    throw new Error("Invalid bounds.");
  }
  const raws: Record<string, string> = {
    south: String(args.south), north: String(args.north),
    west: String(args.west), east: String(args.east),
  };
  return runStatement(host, token, warehouseId, fillParams(loadQuery("exec_active_outage_points"), raws));
}

interface GroupDistBucket { bucket: string; n: number; }
// A small per-customer row for the rail's "Customers" list (top by attention).
interface GroupSampleRow {
  account_number: string;
  premise_number: string;
  customer_class: string;
  engagement_tier: string;
  usage_band: string;
  payment_stressed_flag: boolean;
  churn_risk_band: string;
  critical_care_flag: boolean;
  recent_complaint_count_90d: number;
  premise_complaint_count_90d: number;
  recent_outage_minutes_90d: number;
  // The owning party of this row's premise, if any (bridge_premise_owner)
  // — the drill target when the rail's unit toggle is set to "owner".
  owner_number: string | null;
  owner_display_name: string | null;
}
interface GroupAnalytics {
  n: number;        // grp rows — the denominator for issue/segment prevalence
  total: number;    // current service locations — the headline count (premise grain, matches map/KPIs)
  distinctCustomers: number; // same cohort at customer grain — multi-site customers collapse to one
  // Same cohort at owner grain — a chain or
  // landlord's premises collapse to one owner.
  distinctOwners: number;
  residential: number;
  commercial: number;
  truncated: boolean;
  issues: {
    payment_stressed: number; churn_high: number; critical_care: number;
    liheap: number; complaints_2plus: number; heavy_outages: number;
    // Complaints in the 90-day window. Customer grain: every complaint filed by
    // a cohort customer (each customer once, however many cohort premises they
    // hold). Premise grain: complaints pinned to a cohort premise; `unmapped` =
    // cohort customers' complaints with no resolved premise (legend footnote).
    total_complaints_90d: number; total_complaints_90d_premise: number;
    complaints_90d_unmapped: number;
    avg_digital_adoption: number; avg_outage_min: number;
  };
  load: { groupKwh: number | null; territoryKwh: number | null; groupPeerP75: number | null };
  distributions: Record<string, GroupDistBucket[]>;
  themes: { sub_category: string; n: number }[];
  sample: GroupSampleRow[];
}

// Cap on inlined account numbers — a drawn group can be large; beyond this the
// distributions are still representative and we flag `truncated`.
const GROUP_ACCOUNT_CAP = 10000;

// Demographic + property distributions and load averages for a customer group,
// benchmarked against the whole-territory load average. The group is the exact
// account-number set when supplied (a box/lasso or Ask-the-map result), else
// the viewport bounds+filters slice. All aliases match the rest of this module:
// a = dim_account, c = dim_customer, p = dim_premise.
async function fetchGroupAnalytics(args: {
  host: string; token: string; warehouseId?: string; catalog: string;
  sessionId?: string;
  accountNumbers?: string[];
  bounds?: { south: number; north: number; west: number; east: number };
  customerClasses?: string; usageBands?: string; engagementTiers?: string; issueFlags?: string;
  complaintTheme?: string;
}): Promise<GroupAnalytics> {
  const { host, token, warehouseId, catalog } = args;
  const theme = args.complaintTheme && /^[A-Za-z0-9_]+$/.test(args.complaintTheme) ? args.complaintTheme : undefined;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set.");
  const cc = `${catalog}.${schema}`;

  // Build the cohort's FROM…WHERE. Every mode exposes a/c/p (and restricts to the
  // current customer per premise via bridge is_current). The cohort is whichever
  // way the user defined the focus group, in precedence: an explicit session
  // cohort (focus_set) → an account-number set → a viewport box → else the whole
  // territory (the default focus group when nothing is selected).
  let source: string;
  let truncated = false;
  const sid = args.sessionId && FOCUS_SESSION_RE.test(args.sessionId) ? args.sessionId : undefined;
  const safeAccts = (args.accountNumbers ?? []).filter((id) => /^[A-Za-z0-9_-]+$/.test(id));
  if (sid) {
    // Any focus cohort (hex / draw / attributes / words) — all materialize into
    // focus_set, so analytics is uniform regardless of how it was defined.
    source = `
      FROM ${catalog}.${schema}.app_focus_set fs
      JOIN ${cc}.bridge_account_premise b ON b.customer_id = fs.customer_id AND b.is_current
        AND (fs.premise_id IS NULL OR fs.premise_id = b.premise_id)
      JOIN ${cc}.dim_account a ON a.account_id = b.account_id
      JOIN ${cc}.dim_customer c ON c.customer_id = b.customer_id
      JOIN ${cc}.dim_premise p ON p.premise_id = b.premise_id
      WHERE fs.session_id = '${sid}'`;
  } else if (safeAccts.length > 0) {
    truncated = safeAccts.length > GROUP_ACCOUNT_CAP;
    const inList = safeAccts.slice(0, GROUP_ACCOUNT_CAP).map((id) => `'${id}'`).join(",");
    source = `
      FROM ${cc}.dim_account a
      JOIN ${cc}.bridge_account_premise b ON b.account_id = a.account_id AND b.is_current
      JOIN ${cc}.dim_customer c ON c.customer_id = b.customer_id
      JOIN ${cc}.dim_premise p ON p.premise_id = b.premise_id
      WHERE a.account_number IN (${inList})`;
  } else if (args.bounds && [args.bounds.south, args.bounds.north, args.bounds.west, args.bounds.east].every(Number.isFinite)) {
    const bn = args.bounds;
    source = `
      FROM ${cc}.dim_premise_h3 h3
      JOIN ${cc}.bridge_account_premise b ON b.premise_id = h3.premise_id AND b.is_current
      JOIN ${cc}.dim_account a ON a.account_id = b.account_id
      JOIN ${cc}.dim_customer c ON c.customer_id = b.customer_id
      JOIN ${cc}.dim_premise p ON p.premise_id = b.premise_id
      WHERE h3.latitude BETWEEN ${bn.south} AND ${bn.north}
        AND h3.longitude BETWEEN ${bn.west} AND ${bn.east}${buildFilterSql(args)}`;
  } else {
    // Territory default — the whole service territory (the implicit focus
    // group), narrowed by any live attribute filters (nActiveFilters > 0 with
    // no cohort active — see the top-bar filter chip) so the rail agrees with
    // the map's filtered-but-no-cohort state instead of always reporting
    // whole-territory numbers.
    source = `
      FROM ${cc}.bridge_account_premise b
      JOIN ${cc}.dim_account a ON a.account_id = b.account_id
      JOIN ${cc}.dim_customer c ON c.customer_id = b.customer_id
      JOIN ${cc}.dim_premise p ON p.premise_id = b.premise_id
      WHERE b.is_current${buildFilterSql(args)}`;
  }

  // One categorical breakdown per UNION member. COALESCE blanks → 'Unknown'
  // (commercial customers carry no household demographics). The first four dims
  // are the segment mix (class/usage/engagement/dissatisfaction); the rest are
  // demographics + property. vintage bands the build year.
  const distSql = `
    WITH grp AS (
      SELECT c.customer_class, c.usage_band, c.engagement_tier, c.churn_risk_band,
             c.income_band, c.age_band_hoh, c.household_size, a.account_tenure_band,
             p.building_subtype, p.heating_fuel, p.envelope_quality, p.year_built
      ${source}
    )
    SELECT 'customer_class' AS dim, COALESCE(CAST(customer_class AS STRING), 'Unknown') AS bucket, COUNT(*) AS n FROM grp GROUP BY 2
    UNION ALL SELECT 'usage_band', COALESCE(CAST(usage_band AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'engagement_tier', COALESCE(CAST(engagement_tier AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'churn_risk_band', COALESCE(CAST(churn_risk_band AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'income_band', COALESCE(CAST(income_band AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'age_band_hoh', COALESCE(CAST(age_band_hoh AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'household_size', CASE WHEN household_size IS NULL THEN 'Unknown' WHEN household_size >= 5 THEN '5+' ELSE CAST(household_size AS STRING) END, COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'account_tenure_band', COALESCE(CAST(account_tenure_band AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'building_subtype', COALESCE(CAST(building_subtype AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'heating_fuel', COALESCE(CAST(heating_fuel AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'envelope_quality', COALESCE(CAST(envelope_quality AS STRING), 'Unknown'), COUNT(*) FROM grp GROUP BY 2
    UNION ALL SELECT 'vintage', CASE WHEN year_built IS NULL THEN 'Unknown' WHEN year_built < 1950 THEN 'Pre-1950' WHEN year_built < 1980 THEN '1950–79' WHEN year_built < 2000 THEN '1980–99' WHEN year_built < 2010 THEN '2000–09' ELSE '2010+' END, COUNT(*) FROM grp GROUP BY 2`;

  // Headline counts + issue-mix tallies + load, in one scalar row. `total` is
  // the count of current service locations (premise grain — the headline), the
  // same unit the map cells, dots, KPI bar, and the residential/commercial split
  // all use, so every view agrees. Anchoring to locations (not distinct
  // customer_id) is deliberate: a multi-site commercial customer legitimately
  // occupies several current premises, and each is plotted on the map — so the
  // headline must match that grain (else "1 customer / 4 commercial"). `n`
  // (= grp rows) is the denominator issue/segment prevalence is computed against
  // on the client (identical to total here). `distinct_customers` is the same
  // cohort at customer grain, exposed alongside so the client can label both
  // units explicitly instead of picking one silently.
  const aggSql = `
    WITH base AS (
      SELECT c.customer_id, c.customer_class, c.payment_stressed_flag, c.churn_risk_band,
             c.critical_care_flag, c.liheap_eligible, c.recent_complaint_count_90d,
             c.recent_outage_minutes_90d, c.digital_adoption_score,
             c.avg_monthly_kwh_12mo, c.peer_p75_avg_monthly_kwh, p.premise_id
      ${source}
    ),
    grp AS (
      SELECT base.*, bpo.party_id AS owner_party_id
      FROM base
      LEFT JOIN ${cc}.bridge_premise_owner bpo ON bpo.premise_id = base.premise_id AND bpo.is_current
    ),
    agg AS (
      SELECT COUNT(*) AS n,
             COUNT(*) AS total,
             COUNT(DISTINCT customer_id) AS distinct_customers,
             COUNT(DISTINCT owner_party_id) AS distinct_owners,
             SUM(CASE WHEN customer_class = 'Residential' THEN 1 ELSE 0 END) AS residential,
             SUM(CASE WHEN customer_class = 'Commercial'  THEN 1 ELSE 0 END) AS commercial,
             SUM(CASE WHEN payment_stressed_flag THEN 1 ELSE 0 END) AS payment_stressed,
             SUM(CASE WHEN churn_risk_band = 'high' THEN 1 ELSE 0 END) AS churn_high,
             SUM(CASE WHEN critical_care_flag THEN 1 ELSE 0 END) AS critical_care,
             SUM(CASE WHEN liheap_eligible THEN 1 ELSE 0 END) AS liheap,
             SUM(CASE WHEN recent_complaint_count_90d >= 2 THEN 1 ELSE 0 END) AS complaints_2plus,
             SUM(CASE WHEN recent_outage_minutes_90d >= 180 THEN 1 ELSE 0 END) AS heavy_outages,
             ROUND(AVG(digital_adoption_score))         AS avg_digital_adoption,
             ROUND(AVG(recent_outage_minutes_90d))      AS avg_outage_min,
             ROUND(AVG(avg_monthly_kwh_12mo))           AS group_kwh,
             ROUND(AVG(peer_p75_avg_monthly_kwh))       AS group_peer_p75
      FROM grp
    ),
    terr AS (
      SELECT ROUND(AVG(c.avg_monthly_kwh_12mo)) AS territory_kwh
      FROM ${cc}.bridge_account_premise b
      JOIN ${cc}.dim_customer c ON c.customer_id = b.customer_id
      WHERE b.is_current
    )
    SELECT agg.*, terr.territory_kwh FROM agg CROSS JOIN terr`;

  // Top customers by attention (same score the dots use), for the rail's list.
  // Wrapped so the owner lookup (bridge_premise_owner) is a plain LEFT
  // JOIN on the already-resolved premise_id, no change to any `source` branch.
  const sampleSql = `
    WITH base AS (
      SELECT a.account_number, p.premise_id, p.premise_number, c.customer_class, c.engagement_tier, c.usage_band,
             c.payment_stressed_flag, c.churn_risk_band, c.critical_care_flag,
             c.recent_complaint_count_90d, c.recent_outage_minutes_90d,
             ( ${ATTENTION_SCORE} ) AS attention_score
        ${source}
    )
    SELECT base.*, COALESCE(pcc.n_complaints, 0) AS premise_complaint_count_90d,
           oc.customer_number AS owner_number, bpo.display_name AS owner_display_name
    FROM base
    LEFT JOIN (${PREMISE_COMPLAINTS_90D(cc, theme)}) pcc ON pcc.premise_id = base.premise_id
    LEFT JOIN ${cc}.bridge_premise_owner bpo ON bpo.premise_id = base.premise_id AND bpo.is_current
    LEFT JOIN ${cc}.dim_customer oc ON oc.customer_id = bpo.party_id
    ORDER BY attention_score DESC, account_number
    LIMIT 200`;

  // Top complaint themes for the cohort over the 90-day window.
  const themesSql = `
    SELECT fcc.sub_category AS sub_category, COUNT(*) AS n
    FROM ${cc}.fact_customer_complaints fcc
    JOIN ( SELECT DISTINCT c.customer_id ${source} ) cust ON cust.customer_id = fcc.customer_id
    CROSS JOIN ${cc}.curated_demo_config cfg
    WHERE fcc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date
    GROUP BY fcc.sub_category
    ORDER BY n DESC
    LIMIT 5`;

  // Complaint totals at both grains, counted from the fact (the same rows the
  // drill-in lists show) and narrowed by the layer's theme, so the rail matches
  // the complaint layer at either grain. The client picks the one for its grain.
  // cust/prem are DISTINCT, so the LEFT JOINs can't fan a complaint out.
  const complaintSql = `
    WITH cust AS ( SELECT DISTINCT c.customer_id ${source} ),
    prem AS ( SELECT DISTINCT p.premise_id ${source} )
    SELECT
      COUNT_IF(cust.customer_id IS NOT NULL)                          AS by_customer,
      COUNT_IF(prem.premise_id IS NOT NULL)                           AS by_premise,
      COUNT_IF(cust.customer_id IS NOT NULL AND fcc.premise_id IS NULL) AS unmapped
    FROM ${cc}.fact_customer_complaints fcc
    CROSS JOIN ${cc}.curated_demo_config cfg
    LEFT JOIN cust ON cust.customer_id = fcc.customer_id
    LEFT JOIN prem ON prem.premise_id = fcc.premise_id
    WHERE fcc.complaint_date BETWEEN DATE_SUB(cfg.as_of_date, cfg.complaint_window_days) AND cfg.as_of_date${theme ? `
      AND fcc.sub_category = '${theme}'` : ""}`;

  const [distRows, aggRows, sampleRows, themeRows, complaintRows] = await Promise.all([
    runStatement(host, token, warehouseId, distSql),
    runStatement(host, token, warehouseId, aggSql),
    runStatement(host, token, warehouseId, sampleSql),
    runStatement(host, token, warehouseId, themesSql),
    runStatement(host, token, warehouseId, complaintSql),
  ]);
  const cr = complaintRows[0] ?? {};

  const distributions: Record<string, GroupDistBucket[]> = {};
  for (const r of distRows) {
    const dim = String(r.dim);
    (distributions[dim] ??= []).push({ bucket: String(r.bucket), n: Number(r.n) || 0 });
  }
  for (const k of Object.keys(distributions)) distributions[k].sort((x, y) => y.n - x.n);

  const ar = aggRows[0] ?? {};
  const numOrNull = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const boolOf = (v: unknown) => v === true || v === "true" || v === 1 || v === "1";
  const sample: GroupSampleRow[] = sampleRows.map((r) => ({
    account_number: String(r.account_number ?? ""),
    premise_number: String(r.premise_number ?? ""),
    customer_class: String(r.customer_class ?? ""),
    engagement_tier: String(r.engagement_tier ?? ""),
    usage_band: String(r.usage_band ?? ""),
    payment_stressed_flag: boolOf(r.payment_stressed_flag),
    churn_risk_band: String(r.churn_risk_band ?? ""),
    critical_care_flag: boolOf(r.critical_care_flag),
    recent_complaint_count_90d: Number(r.recent_complaint_count_90d) || 0,
    premise_complaint_count_90d: Number(r.premise_complaint_count_90d) || 0,
    recent_outage_minutes_90d: Number(r.recent_outage_minutes_90d) || 0,
    owner_number: r.owner_number != null ? String(r.owner_number) : null,
    owner_display_name: r.owner_display_name != null ? String(r.owner_display_name) : null,
  }));

  return {
    n: Number(ar.n) || 0,
    total: Number(ar.total) || 0,
    distinctCustomers: Number(ar.distinct_customers) || 0,
    distinctOwners: Number(ar.distinct_owners) || 0,
    residential: Number(ar.residential) || 0,
    commercial: Number(ar.commercial) || 0,
    truncated,
    issues: {
      payment_stressed: Number(ar.payment_stressed) || 0,
      churn_high: Number(ar.churn_high) || 0,
      critical_care: Number(ar.critical_care) || 0,
      liheap: Number(ar.liheap) || 0,
      complaints_2plus: Number(ar.complaints_2plus) || 0,
      heavy_outages: Number(ar.heavy_outages) || 0,
      total_complaints_90d: Number(cr.by_customer) || 0,
      total_complaints_90d_premise: Number(cr.by_premise) || 0,
      complaints_90d_unmapped: Number(cr.unmapped) || 0,
      avg_digital_adoption: Number(ar.avg_digital_adoption) || 0,
      avg_outage_min: Number(ar.avg_outage_min) || 0,
    },
    load: {
      groupKwh: numOrNull(ar.group_kwh),
      territoryKwh: numOrNull(ar.territory_kwh),
      groupPeerP75: numOrNull(ar.group_peer_p75),
    },
    distributions,
    themes: themeRows.map((r) => ({ sub_category: String(r.sub_category ?? ""), n: Number(r.n) || 0 })),
    sample,
  };
}

// Resolve a set of customer_ids to positions + attributes (for "ask the map"
// results). Ids inlined after sanitizing to avoid parameter-size limits.
async function enrichCustomers(args: {
  host: string; token: string; warehouseId?: string; catalog: string; ids: string[];
}): Promise<Record<string, unknown>[]> {
  const { host, token, warehouseId, catalog } = args;
  if (!warehouseId) throw new Error("DATABRICKS_WAREHOUSE_ID not set (needed to resolve customer positions).");
  const safe = args.ids.filter((id) => /^[A-Za-z0-9_-]+$/.test(id));
  if (safe.length === 0) return [];
  const inList = safe.map((id) => `'${id}'`).join(",");
  // Genie answers in customer_id; resolve each matched customer to its CURRENT
  // account(s) + premise position (bridge is_current). Residential 1:1 → one
  // dot; a multi-site chain customer → a dot per site, which correctly paints
  // all of that customer's premises.
  const statement = `
    SELECT ${POINT_COLS}
    FROM ${catalog}.${schema}.dim_customer c
    JOIN ${catalog}.${schema}.bridge_account_premise b ON b.customer_id = c.customer_id AND b.is_current
    JOIN ${catalog}.${schema}.dim_account a ON a.account_id = b.account_id
    JOIN ${catalog}.${schema}.dim_premise_h3 h3 ON h3.premise_id = b.premise_id${POINT_JOINS(catalog, schema)}
    WHERE c.customer_id IN (${inList})`;
  return runStatement(host, token, warehouseId, statement);
}

// A Genie query's signature, so /api/focus/set will run it (cohortSig.ts).
// Not past FOCUS_SQL_MAX: focus/set would refuse it anyway.
function signed(sql: unknown): { sqlSig?: string } {
  return typeof sql === "string" && sql.trim() && sql.trim().length <= FOCUS_SQL_MAX
    ? { sqlSig: signCohortSql(sql, resolveCatalog(), resolveSchema()) }
    : {};
}

export async function askGenie(args: {
  host: string;
  token: string;
  spaceId: string;
  question: string;
  // The question for a new conversation (it has no earlier context).
  questionIfNew?: string;
  conversationId?: string;
}): Promise<AskResult> {
  const { host, token, spaceId, question, conversationId } = args;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const base = `${host}/api/2.0/genie/spaces/${spaceId}`;

  // 1) Start or continue the conversation.
  // enable_visualization: Genie also makes a chart when one fits.
  const msgBody = (content: string) => JSON.stringify({ content, enable_visualization: true });
  let cid = conversationId && GENIE_ID_RE.test(conversationId) ? conversationId : undefined;
  let mid: string | undefined;
  let restarted = false;
  if (cid) {
    const r = await fetch(`${base}/conversations/${cid}/messages`, { method: "POST", headers, body: msgBody(question) });
    if (r.ok) {
      const j: any = await r.json();
      mid = j.message_id ?? j.id ?? j.message?.id;
    } else if (r.status === 404) {
      // The conversation is gone (deleted, expired): start a new one rather
      // than fail every follow-up. Other errors (a message still running, a
      // bad request) are reported, keeping the conversation.
      console.warn(`[genie/ask] create-message ${r.status}; starting a new conversation: ${(await r.text()).slice(0, 200)}`);
      cid = undefined;
      restarted = true;
    } else {
      throw new Error(`create-message ${r.status}: ${await r.text()}`);
    }
  }
  if (!cid) {
    const r = await fetch(`${base}/start-conversation`, {
      method: "POST", headers, body: msgBody(conversationId ? (args.questionIfNew ?? question) : question),
    });
    if (!r.ok) throw new Error(`start-conversation ${r.status}: ${await r.text()}`);
    const j: any = await r.json();
    cid = j.conversation_id ?? j.conversation?.id;
    mid = j.message_id ?? j.message?.id;
  }

  // Ids from Genie's responses go into URL paths below: accept only id-shaped values.
  if (!GENIE_ID_RE.test(String(cid)) || !GENIE_ID_RE.test(String(mid))) {
    throw new Error("Genie returned an unexpected conversation or message id.");
  }

  // 2) Poll the message until it finishes.
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let msg: any;
  let wait = POLL_INTERVAL_MS;
  for (;;) {
    const r = await fetch(`${base}/conversations/${cid}/messages/${mid}`, { headers });
    if (!r.ok) throw new Error(`poll ${r.status}: ${await r.text()}`);
    msg = await r.json();
    if (["COMPLETED", "FAILED", "CANCELLED", "QUERY_RESULT_EXPIRED"].includes(msg.status)) break;
    if (Date.now() + wait > deadline) throw new GenieTimeout(cid);
    await sleep(wait);
    wait = Math.min(POLL_INTERVAL_MAX_MS, Math.round(wait * 1.5));
  }

  const attachments: any[] = msg?.attachments ?? [];
  const text: string | undefined = attachments.find((a) => a.text)?.text?.content;

  if (!msg || msg.status !== "COMPLETED") {
    // FAILED / CANCELLED / QUERY_RESULT_EXPIRED: no rows, but whatever query
    // Genie wrote is still shown under "How Genie got this".
    const q = attachments.find((a) => a.query)?.query;
    return {
      conversationId: cid, messageId: mid, status: msg?.status ?? "TIMEOUT",
      label: text ?? question, customerIds: [], count: 0, totalRowCount: 0,
      truncated: false, hasCustomerId: false, text, restarted,
      ...(q ? { logic: genieLogic(q), sql: q.query, ...signed(q.query) } : {}),
    };
  }

  // 3) Pull the query attachment's result and extract customer_id.
  const qAtt = attachments.find((a) => a.query);
  const suggestedQuestions: string[] | undefined = attachments.find((a) => a.suggested_questions)?.suggested_questions?.questions;
  if (!qAtt) {
    return {
      conversationId: cid, messageId: mid, status: "NO_QUERY",
      label: text ?? question, customerIds: [], count: 0, totalRowCount: 0,
      truncated: false, hasCustomerId: false, text, suggestedQuestions, restarted,
    };
  }
  const vizAttachmentId: string | undefined = attachments.find((a) => a.viz?.query_attachment_id === qAtt.attachment_id)?.attachment_id;
  const aid = qAtt.attachment_id;
  if (!GENIE_ID_RE.test(String(aid))) throw new Error("Genie returned an unexpected attachment id.");
  const rr = await fetch(`${base}/conversations/${cid}/messages/${mid}/attachments/${aid}/query-result`, { headers });
  if (!rr.ok) throw new Error(`query-result ${rr.status}: ${await rr.text()}`);
  const rj: any = await rr.json();
  const sr = rj.statement_response ?? rj;
  const cols: any[] = sr.manifest?.schema?.columns ?? [];
  const idIdx = cols.findIndex((c) => c.name === "customer_id");
  const rows: any[][] = sr.result?.data_array ?? [];
  const customerIds = idIdx >= 0
    ? (rows.map((row) => row[idIdx]).filter((v): v is string => typeof v === "string" && v.length > 0))
    : [];
  const totalRowCount: number = sr.manifest?.total_row_count ?? customerIds.length;

  // Compact result table for analytical answers (capped rows + columns).
  const columns = cols.map((c) => c.name as string);
  const sampleRows = rows.slice(0, 100).map((row) =>
    row.map((v) => (v == null ? null : String(v))),
  );

  return {
    conversationId: cid, messageId: mid, status: "COMPLETED",
    label: qAtt.query?.description ?? text ?? question,
    customerIds, count: customerIds.length, totalRowCount,
    truncated: totalRowCount >= GENIE_ROW_CAP,
    hasCustomerId: idIdx >= 0,
    text, sql: qAtt.query?.query, ...signed(qAtt.query?.query),
    columns, rows: sampleRows,
    logic: genieLogic(qAtt.query), vizAttachmentId, suggestedQuestions, restarted,
  };
}

export const geniePlugin = toPlugin(GeniePlugin);
