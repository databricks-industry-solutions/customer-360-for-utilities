// Submit Feedback: POST /api/feedback stores an
// annotated screenshot in a UC volume and one row in a Delta table, both in
// the <schema>_feedback schema, always as the app service principal.
//
// - The body is one binary envelope (client/src/feedback/envelope.ts): JSON metadata plus
//   the PNG. AppKit's global JSON parser caps bodies at 1 MB, and a base64 PNG
//   would be a third bigger anyway.
// - The client proposes feedback_id (a UUID minted when the dialog opens) so a
//   retry after a lost response is idempotent: an existing row for the same
//   actor with the same image and message is a success without rewriting
//   anything. If the image or message changed (say a redaction was added after
//   a lost response), the stored PNG and row are replaced, so the earlier,
//   less-redacted image doesn't survive. A row for another actor is a 409 and
//   the file is never touched.
// - "Sent" means both writes succeeded. Upload ok + insert failed returns a
//   retryable 503; the daily sweep (app/setup/05_feedback_sweep.py) deletes a
//   PNG with no row after 24 h.
// - Never log the image, the message or app_context.
import { createHash } from "node:crypto";
import express, { type Application, type Request, type Response } from "express";
import { z } from "zod";
import { actorFrom } from "./appState";
import { resolveCatalog, resolveHost, resolveSpToken, runStatement, type StatementParam } from "./dbx";
import { FEEDBACK_CONTENT_TYPE, MAX_META_BYTES, MAX_PNG_BYTES, parseEnvelope, pngDimensions } from "../client/src/feedback/envelope";

export const MAX_DIMENSION = 8192;
export const MAX_PIXELS = 40_000_000;
export const RATE_LIMIT = 5;
export const RATE_WINDOW_MS = 60_000;
// Envelope = metadata (≤ 64 KiB) + PNG (≤ 10 MiB).
const BODY_LIMIT = MAX_PNG_BYTES + MAX_META_BYTES + 4;
const IDENT_RE = /^[A-Za-z0-9_]+$/;

export const feedbackMeta = z.object({
  feedback_id: z.uuid(),
  message: z.string().trim().min(1).max(4000),
  route: z.string().max(500).default(""),
  app_context: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type FeedbackMeta = z.infer<typeof feedbackMeta>;

export interface StoredFeedback {
  actor_id: string;
  message: string;
  screenshot_path: string;
  content_sha256: string;
}

export interface FeedbackRow {
  feedback_id: string;
  actor_id: string;
  user_email: string | null;
  message: string;
  route: string;
  app_context: string;
  app_version: string;
  screenshot_path: string;
  content_sha256: string;
}

// The two durable writes, plus the idempotency lookup. Swapped for fakes in
// tests.
export interface FeedbackStore {
  // The existing row with this id, or null when there is none.
  find(feedbackId: string): Promise<StoredFeedback | null>;
  upload(volumePath: string, png: Uint8Array): Promise<void>;
  insert(row: FeedbackRow): Promise<void>;
}

export function feedbackSchema(): string {
  const s = process.env.FEEDBACK_SCHEMA;
  if (!s) throw new Error("FEEDBACK_SCHEMA is not set.");
  return s;
}

export function volumePathFor(catalog: string, schema: string, feedbackId: string, at: Date): string {
  const yyyy = String(at.getUTCFullYear());
  const mm = String(at.getUTCMonth() + 1).padStart(2, "0");
  return `/Volumes/${catalog}/${schema}/app_feedback/${yyyy}/${mm}/${feedbackId}.png`;
}

export function warehouseStore(catalog: string, schema: string): FeedbackStore {
  if (!IDENT_RE.test(catalog) || !IDENT_RE.test(schema)) throw new Error("invalid feedback catalog/schema");
  const table = `\`${catalog}\`.\`${schema}\`.app_feedback`;
  const ctx = async () => {
    const host = resolveHost();
    const token = await resolveSpToken(host);
    const warehouseId = process.env.DATABRICKS_WAREHOUSE_ID;
    if (!host || !token || !warehouseId) throw new Error("service principal auth or warehouse unavailable");
    return { host, token, warehouseId };
  };
  const str = (name: string, value: string | null): StatementParam => ({ name, value, type: "STRING" });
  return {
    async find(feedbackId) {
      const { host, token, warehouseId } = await ctx();
      const rows = await runStatement(host, token, warehouseId,
        `SELECT actor_id, message, screenshot_path, content_sha256 FROM ${table} WHERE feedback_id = :feedback_id LIMIT 1`,
        undefined, [str("feedback_id", feedbackId)]);
      if (!rows.length) return null;
      const r = rows[0];
      return {
        actor_id: String(r.actor_id), message: String(r.message),
        screenshot_path: String(r.screenshot_path), content_sha256: String(r.content_sha256),
      };
    },
    async upload(volumePath, png) {
      const { host, token } = await ctx();
      const r = await fetch(`${host}/api/2.0/fs/files${encodeURI(volumePath)}?overwrite=true`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
        body: png,
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) throw new Error(`volume upload ${r.status}: ${(await r.text()).slice(0, 300)}`);
    },
    async insert(row) {
      const { host, token, warehouseId } = await ctx();
      // MERGE on feedback_id: insert, or replace the same actor's submission
      // (a changed retry). Another actor's row is never updated.
      await runStatement(host, token, warehouseId,
        `MERGE INTO ${table} t
         USING (SELECT :feedback_id AS feedback_id, current_timestamp() AS submitted_at,
                       :actor_id AS actor_id, :user_email AS user_email, :message AS message,
                       :route AS route, parse_json(:app_context) AS app_context,
                       :app_version AS app_version, :screenshot_path AS screenshot_path,
                       to_file(:screenshot_path) AS screenshot, :content_sha256 AS content_sha256) s
         ON t.feedback_id = s.feedback_id
         WHEN MATCHED AND t.actor_id = s.actor_id THEN UPDATE SET
           message = s.message, route = s.route, app_context = s.app_context, app_version = s.app_version,
           screenshot_path = s.screenshot_path, screenshot = s.screenshot, content_sha256 = s.content_sha256
         WHEN NOT MATCHED THEN INSERT *`,
        undefined,
        [
          str("feedback_id", row.feedback_id), str("actor_id", row.actor_id), str("user_email", row.user_email),
          str("message", row.message), str("route", row.route), str("app_context", row.app_context),
          str("app_version", row.app_version), str("screenshot_path", row.screenshot_path),
          str("content_sha256", row.content_sha256),
        ]);
    },
  };
}

// Errors that mean app_feedback_setup or the grants (grant-permissions.sh)
// haven't been run for this target.
export function isSetupError(message: string): boolean {
  return /TABLE_OR_VIEW_NOT_FOUND|SCHEMA_NOT_FOUND|VOLUME_NOT_FOUND|INSUFFICIENT_PERMISSIONS|PERMISSION_DENIED|volume upload 40[34]\b/.test(message);
}

// Sliding window per actor, per replica. Good enough to stop a stuck client
// or a script; not a quota.
export function rateLimiter(limit = RATE_LIMIT, windowMs = RATE_WINDOW_MS, now = () => Date.now()) {
  const hits = new Map<string, number[]>();
  return (actor: string): boolean => {
    const t = now();
    const recent = (hits.get(actor) ?? []).filter((x) => t - x < windowMs);
    if (recent.length >= limit) { hits.set(actor, recent); return false; }
    recent.push(t);
    hits.set(actor, recent);
    // Keep the map from growing with idle actors.
    if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((x) => t - x < windowMs)) hits.delete(k);
    return true;
  };
}

export interface FeedbackDeps {
  store: () => FeedbackStore;
  catalog: () => string;
  schema: () => string;
  appVersion: string;
  allow?: (actor: string) => boolean;
  now?: () => Date;
}

export function feedbackRouter(deps: FeedbackDeps): express.Router {
  const r = express.Router();
  const allow = deps.allow ?? rateLimiter();
  const now = deps.now ?? (() => new Date());
  r.post("/", express.raw({ type: FEEDBACK_CONTENT_TYPE, limit: BODY_LIMIT }), async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const actor = actorFrom(req);
    if (!actor) { res.status(401).json({ error: "No user identity on the request." }); return; }
    if (!Buffer.isBuffer(req.body) || req.get("content-type")?.split(";")[0].trim() !== FEEDBACK_CONTENT_TYPE) {
      res.status(415).json({ error: `Expected ${FEEDBACK_CONTENT_TYPE}.` });
      return;
    }
    const env = parseEnvelope(req.body);
    if (!env.ok) { res.status(400).json({ error: env.error }); return; }
    const parsed = feedbackMeta.safeParse(env.meta);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid feedback.", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
      return;
    }
    const meta = parsed.data;
    const appContext = JSON.stringify(meta.app_context);
    if (appContext.length > 16 * 1024) { res.status(400).json({ error: "app_context is too large." }); return; }
    const dims = pngDimensions(env.png);
    if (!dims) { res.status(400).json({ error: "Screenshot is not a PNG." }); return; }
    if (dims.width > MAX_DIMENSION || dims.height > MAX_DIMENSION || dims.width * dims.height > MAX_PIXELS) {
      res.status(400).json({ error: "Screenshot dimensions are too large." });
      return;
    }
    if (!allow(actor)) { res.status(429).json({ error: "Too many feedback submissions; try again in a minute." }); return; }

    const id = meta.feedback_id;
    const sha = createHash("sha256").update(env.png).digest("hex");
    let stage = "lookup";
    try {
      const store = deps.store();
      const existing = await store.find(id);
      if (existing) {
        if (existing.actor_id !== actor) { res.status(409).json({ error: "This feedback id is already in use." }); return; }
        if (existing.content_sha256 === sha && existing.message === meta.message) {
          res.json({ feedback_id: id, duplicate: true });
          return;
        }
      }
      // A changed retry overwrites the file it already stored.
      const path = existing?.screenshot_path ?? volumePathFor(deps.catalog(), deps.schema(), id, now());
      stage = "upload";
      await store.upload(path, env.png);
      stage = "insert";
      const email = req.headers["x-forwarded-email"];
      await store.insert({
        feedback_id: id,
        actor_id: actor,
        user_email: typeof email === "string" && email.length > 0 && email.length <= 320 ? email : null,
        message: meta.message,
        route: meta.route,
        app_context: appContext,
        app_version: deps.appVersion,
        screenshot_path: path,
        content_sha256: sha,
      });
      console.log(`[feedback] ${existing ? "replaced" : "stored"} ${id} (${env.png.length} bytes, ${dims.width}x${dims.height})`);
      res.json(existing ? { feedback_id: id, replaced: true } : { feedback_id: id });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[feedback] ${id} failed at ${stage}:`, msg.slice(0, 300));
      // Missing table/volume or grants won't fix themselves on retry.
      if (isSetupError(msg)) {
        res.status(503).json({ error: "Feedback isn't set up on this deployment yet. Please tell the app's owner.", retryable: false });
        return;
      }
      res.status(503).json({ error: "Feedback couldn't be saved. Please try again.", retryable: true, feedback_id: id });
    }
  });
  r.use((_req, res) => { res.status(404).json({ error: "Not found." }); });
  return r;
}

export function registerFeedback(server: { extend(fn: (app: Application) => void): void }): void {
  if (!process.env.FEEDBACK_SCHEMA) {
    console.warn("[feedback] FEEDBACK_SCHEMA is not set: /api/feedback is off");
    return;
  }
  const router = feedbackRouter({
    store: () => warehouseStore(resolveCatalog(), feedbackSchema()),
    catalog: resolveCatalog,
    schema: feedbackSchema,
    appVersion: process.env.APP_VERSION || "unknown",
  });
  server.extend((app) => { app.use("/api/feedback", router); });
  console.log("[feedback] /api/feedback on");
}
