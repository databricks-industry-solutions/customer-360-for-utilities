// App state in Lakebase: per-user
// preferences, recently opened entities, pins and saved focus groups, under
// /api/me/*.
//
// - The `app_state` schema is created and owned by the app SP, here, through
//   a transactional migration ledger (app_state.schema_migrations). Every
//   replica runs migrate() at boot; an advisory lock serialises them.
// - The actor is the Apps proxy's x-forwarded-user header, never request
//   content. Bodies are validated strictly, so a client-supplied actor_id is a
//   400, not ignored.
// - Parameterized SQL only. The schema name is an identifier checked against
//   IDENT_RE (it is a constant in production; tests use scratch schemas).
import express, { type Application, type Request, type Response } from "express";
import { z } from "zod";
import { withTimeout } from "./withTimeout";
import { resolveCatalog, resolveSchema } from "./dbx";
import { focusGroupSql } from "./focusGroupSql";
import { FOCUS_GROUP_MAX_CELLS, FOCUS_GROUP_MAX_VERTICES, FOCUS_NOTES_MAX, FOCUS_SQL_MAX } from "../client/src/focusLimits";
import { MAP_LAYER_IDS } from "../client/src/map/mapLayers";
import { COHORT_SIG_RE } from "./cohortSig";

export { FOCUS_GROUP_MAX_CELLS, FOCUS_GROUP_MAX_VERTICES };

export interface PgClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  release(): void;
}
export interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  connect(): Promise<PgClient>;
}

export const APP_STATE_SCHEMA = "app_state";
export const RECENTS_CAP = 50;
export const PINS_CAP = 100;
export const FOCUS_GROUPS_CAP = 50;
export const RECENTS_RETENTION_DAYS = 90;
// Per request handler (after migrations are ready). The handler runs up to a
// handful of statements in one transaction: 5 s connect (covers a wake from
// scale to zero) plus a few ms each when warm; statement_timeout is 2 s.
export const TIMEOUT_MS = 7_500;
// Waiting for the boot migration (multi-statement DDL, possibly after a wake),
// separately from the handler's own budget.
export const READY_TIMEOUT_MS = 15_000;

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
// pg_advisory_xact_lock(int4, int4) namespaces, so migration and per-actor
// locks never collide with each other or with other code's one-arg locks.
const LOCK_NS_MIGRATE = 360_001;
const LOCK_NS_ACTOR = 360_002;

export function checkSchema(schema: string): string {
  if (!IDENT_RE.test(schema)) throw new Error(`invalid app_state schema ${JSON.stringify(schema)}`);
  return `"${schema}"`;
}

export interface Migration { version: number; name: string; sql: (s: string) => string[] }

// Append only. Never edit an applied migration; add the next version.
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "preferences, recents, pins",
    sql: (s) => [
      `CREATE TABLE ${s}.user_preferences (
         actor_id   text PRIMARY KEY,
         prefs      jsonb NOT NULL DEFAULT '{}'::jsonb,
         updated_at timestamptz NOT NULL DEFAULT now())`,
      `CREATE TABLE ${s}.user_recent_entities (
         actor_id    text NOT NULL,
         entity_type text NOT NULL CHECK (entity_type IN ('premise', 'customer', 'owner')),
         entity_key  text NOT NULL,
         label       text,
         viewed_at   timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (actor_id, entity_type, entity_key))`,
      `CREATE INDEX user_recent_entities_actor_viewed ON ${s}.user_recent_entities (actor_id, viewed_at DESC)`,
      `CREATE INDEX user_recent_entities_viewed ON ${s}.user_recent_entities (viewed_at)`,
      `CREATE TABLE ${s}.user_pins (
         actor_id    text NOT NULL,
         entity_type text NOT NULL CHECK (entity_type IN ('premise', 'customer', 'owner')),
         entity_key  text NOT NULL,
         label       text,
         pinned_at   timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (actor_id, entity_type, entity_key))`,
    ],
  },
  {
    version: 2,
    name: "saved focus groups",
    // A group is the definition that rebuilds the cohort (re-run on load),
    // never its members; the counts are as of saving.
    sql: (s) => [
      `CREATE TABLE ${s}.user_focus_groups (
         actor_id   text NOT NULL,
         group_id   uuid NOT NULL DEFAULT gen_random_uuid(),
         name       text NOT NULL,
         definition jsonb NOT NULL,
         locations  integer,
         customers  integer,
         created_at timestamptz NOT NULL DEFAULT now(),
         updated_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (actor_id, group_id))`,
      `CREATE UNIQUE INDEX user_focus_groups_actor_name ON ${s}.user_focus_groups (actor_id, lower(name))`,
    ],
  },
  {
    version: 3,
    name: "focus group notes and stats",
    // notes: the user's write-up. stats: the group's key figures as of saving.
    sql: (s) => [
      `ALTER TABLE ${s}.user_focus_groups ADD COLUMN notes text, ADD COLUMN stats jsonb`,
    ],
  },
];

async function inTransaction<T>(db: Db, fn: (c: PgClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// Applies every pending migration in one transaction. Returns the versions
// applied by this call (empty when already current).
export async function migrate(db: Db, schema = APP_STATE_SCHEMA, migrations = MIGRATIONS): Promise<number[]> {
  const s = checkSchema(schema);
  return inTransaction(db, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_NS_MIGRATE, schema]);
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
    await c.query(`CREATE TABLE IF NOT EXISTS ${s}.schema_migrations (
      version    integer PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await c.query(`SELECT version FROM ${s}.schema_migrations`);
    const done = new Set(rows.map((r) => Number(r.version)));
    const applied: number[] = [];
    for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
      if (done.has(m.version)) continue;
      for (const stmt of m.sql(s)) await c.query(stmt);
      await c.query(`INSERT INTO ${s}.schema_migrations (version, name) VALUES ($1, $2)`, [m.version, m.name]);
      applied.push(m.version);
    }
    return applied;
  });
}

// Retention: recents older than 90 days. Pins and preferences stay
// until deleted. Returns the number of rows removed.
export async function cleanupRecents(db: Db, schema = APP_STATE_SCHEMA, days = RECENTS_RETENTION_DAYS): Promise<number> {
  const s = checkSchema(schema);
  const r = await db.query(`DELETE FROM ${s}.user_recent_entities WHERE viewed_at < now() - make_interval(days => $1)`, [days]);
  return r.rowCount ?? 0;
}

// ---------------------------------------------------------------- validation

export const ENTITY_TYPES = ["premise", "customer", "owner"] as const;
// FEMA UUID premise numbers and hex account/owner numbers.
const entityKey = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
// Display text only (an address or a name), rendered as text by React. Blank
// becomes null rather than failing the whole request.
const label = z.string().trim().max(200).transform((v) => v || null).nullish();

export const entityBody = z.strictObject({ entity_type: z.enum(ENTITY_TYPES), entity_key: entityKey, label });
export const entityParams = z.strictObject({ entity_type: z.enum(ENTITY_TYPES), entity_key: entityKey });
export const preferencesBody = z.strictObject({
  theme: z.enum(["dark", "light"]).optional(),
  navCollapsed: z.boolean().optional(),
  mapLayer: z.enum(MAP_LAYER_IDS).optional(),
});
export type Preferences = z.infer<typeof preferencesBody>;

// A saved focus group's definition: what /api/focus/set needs to rebuild the
// cohort. Sizes stay under the JSON body limit; /focus/set validates again
// when the group is loaded.
const grain = z.enum(["premise", "customer", "owner"]).nullish();
const csv = z.string().max(500).regex(/^[A-Za-z0-9_,\- ]*$/);
const focusFilters = z.strictObject({
  customerClasses: csv.optional(), usageBands: csv.optional(), engagementTiers: csv.optional(), issueFlags: csv.optional(),
});
const lonLat = z.tuple([z.number().finite().min(-180).max(180), z.number().finite().min(-90).max(90)]);
export const focusDefinition = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("sql"), sql: z.string().trim().max(FOCUS_SQL_MAX).regex(/^(with|select)\b/i, "must be a SELECT/WITH query"),
    // Groups saved before signing have none; /focus/set then refuses them.
    sqlSig: z.string().regex(COHORT_SIG_RE).optional(),
  }),
  z.strictObject({ kind: z.literal("filters"), filters: focusFilters }),
  z.strictObject({
    kind: z.literal("hexes"), resolution: z.number().int().min(5).max(9),
    cells: z.array(z.string().regex(/^[0-9a-fA-F]{1,16}$/)).min(1).max(FOCUS_GROUP_MAX_CELLS), grain,
  }),
  z.strictObject({
    kind: z.literal("shape"), polygon: z.array(lonLat).min(3).max(FOCUS_GROUP_MAX_VERTICES), grain, filters: focusFilters.optional(),
    complaintTheme: z.string().regex(/^[A-Za-z0-9_]{1,60}$/).optional(),
  }),
]);
export type FocusDefinition = z.infer<typeof focusDefinition>;
const groupName = z.string().trim().min(1).max(80);
const count = z.number().int().min(0).nullish();
const figure = z.number().finite().nullish();
// Key figures as of saving, shown on the My Focus Groups page.
export const focusStats = z.strictObject({
  residential: count, commercial: count, owners: count,
  paymentStressed: count, dissatisfied: count, criticalCare: count, complaints2plus: count, heavyOutages: count,
  sampleSize: count, complaints90d: count,
  avgOutageMin: figure, digitalAdoption: figure, avgMonthlyKwh: figure, territoryMonthlyKwh: figure,
  topThemes: z.array(z.strictObject({ theme: z.string().regex(/^[A-Za-z0-9_ ]{1,60}$/), n: z.number().int().min(0) })).max(5).optional(),
});
export type FocusStats = z.infer<typeof focusStats>;
export const focusGroupBody = z.strictObject({
  name: groupName, definition: focusDefinition, locations: count, customers: count, stats: focusStats.nullish(),
});
// A rename, a new write-up (empty clears it), or both.
export const focusGroupPatch = z.strictObject({
  name: groupName.optional(), notes: z.string().max(FOCUS_NOTES_MAX).optional(),
}).refine((b) => b.name !== undefined || b.notes !== undefined, "name or notes required");
export const focusGroupParams = z.strictObject({ group_id: z.string().uuid() });
const GROUP_COLS = "group_id, name, definition, locations, customers, notes, stats, created_at, updated_at";
export type FocusGroupResult = "ok" | "duplicate" | "cap" | "missing";

// The viewer, from the Apps proxy. Only the proxy can set this header; the
// local dev server (NODE_ENV=development) has no proxy, so it uses one fixed
// local actor.
export function actorFrom(req: Request): string | null {
  const v = req.headers?.["x-forwarded-user"];
  if (typeof v === "string" && v.length > 0 && v.length <= 256) return v;
  if (process.env.NODE_ENV === "development") return "local-dev";
  return null;
}

// --------------------------------------------------------------- data access

export function appStateStore(db: Db, schema = APP_STATE_SCHEMA) {
  const s = checkSchema(schema);
  return {
    async getPreferences(actor: string): Promise<Preferences> {
      const { rows } = await db.query(`SELECT prefs FROM ${s}.user_preferences WHERE actor_id = $1`, [actor]);
      return (rows[0]?.prefs as Preferences) ?? {};
    },
    // Merges into the stored document: only the keys sent change.
    async putPreferences(actor: string, prefs: Preferences): Promise<Preferences> {
      const { rows } = await db.query(
        `INSERT INTO ${s}.user_preferences AS p (actor_id, prefs) VALUES ($1, $2::jsonb)
         ON CONFLICT (actor_id) DO UPDATE SET prefs = p.prefs || EXCLUDED.prefs, updated_at = now()
         RETURNING prefs`,
        [actor, JSON.stringify(prefs)],
      );
      return rows[0].prefs as Preferences;
    },
    async listRecents(actor: string) {
      const { rows } = await db.query(
        `SELECT entity_type, entity_key, label, viewed_at FROM ${s}.user_recent_entities
         WHERE actor_id = $1 AND viewed_at >= now() - make_interval(days => $2)
         ORDER BY viewed_at DESC, entity_type, entity_key LIMIT $3`,
        [actor, RECENTS_RETENTION_DAYS, RECENTS_CAP],
      );
      return rows;
    },
    // Upsert, then trim to the newest RECENTS_CAP, in one transaction under a
    // per-actor lock, so concurrent opens can't leave more than the cap.
    async touchRecent(actor: string, type: string, key: string, lbl: string | null | undefined): Promise<void> {
      await inTransaction(db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_NS_ACTOR, actor]);
        await c.query(
          `INSERT INTO ${s}.user_recent_entities AS r (actor_id, entity_type, entity_key, label, viewed_at)
           VALUES ($1, $2, $3, $4, clock_timestamp())
           ON CONFLICT (actor_id, entity_type, entity_key)
           DO UPDATE SET viewed_at = EXCLUDED.viewed_at, label = COALESCE(EXCLUDED.label, r.label)`,
          [actor, type, key, lbl ?? null],
        );
        await c.query(
          `DELETE FROM ${s}.user_recent_entities d USING (
             SELECT entity_type, entity_key FROM ${s}.user_recent_entities
             WHERE actor_id = $1 ORDER BY viewed_at DESC, entity_type, entity_key OFFSET $2) old
           WHERE d.actor_id = $1 AND d.entity_type = old.entity_type AND d.entity_key = old.entity_key`,
          [actor, RECENTS_CAP],
        );
      });
    },
    async listPins(actor: string) {
      const { rows } = await db.query(
        `SELECT entity_type, entity_key, label, pinned_at FROM ${s}.user_pins
         WHERE actor_id = $1 ORDER BY pinned_at DESC, entity_type, entity_key LIMIT $2`,
        [actor, PINS_CAP],
      );
      return rows;
    },
    // false when the actor is at PINS_CAP and this is a new pin.
    async putPin(actor: string, type: string, key: string, lbl: string | null | undefined): Promise<boolean> {
      return inTransaction(db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_NS_ACTOR, actor]);
        const { rows } = await c.query(
          `SELECT count(*)::int AS n,
                  bool_or(entity_type = $2 AND entity_key = $3) AS present
           FROM ${s}.user_pins WHERE actor_id = $1`,
          [actor, type, key],
        );
        if (!rows[0]?.present && Number(rows[0]?.n ?? 0) >= PINS_CAP) return false;
        await c.query(
          `INSERT INTO ${s}.user_pins AS p (actor_id, entity_type, entity_key, label) VALUES ($1, $2, $3, $4)
           ON CONFLICT (actor_id, entity_type, entity_key) DO UPDATE SET label = COALESCE(EXCLUDED.label, p.label)`,
          [actor, type, key, lbl ?? null],
        );
        return true;
      });
    },
    async deletePin(actor: string, type: string, key: string): Promise<void> {
      await db.query(`DELETE FROM ${s}.user_pins WHERE actor_id = $1 AND entity_type = $2 AND entity_key = $3`, [actor, type, key]);
    },
    async listFocusGroups(actor: string) {
      const { rows } = await db.query(
        `SELECT ${GROUP_COLS} FROM ${s}.user_focus_groups
         WHERE actor_id = $1 ORDER BY updated_at DESC, group_id LIMIT $2`,
        [actor, FOCUS_GROUPS_CAP],
      );
      return rows;
    },
    // Under the per-actor lock, so concurrent saves can't pass the cap.
    async createFocusGroup(actor: string, g: z.infer<typeof focusGroupBody>):
      Promise<{ result: "ok"; group: Record<string, unknown> } | { result: "duplicate" | "cap" }> {
      return inTransaction(db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_NS_ACTOR, actor]);
        const { rows } = await c.query(
          `SELECT count(*)::int AS n, bool_or(lower(name) = lower($2)) AS taken FROM ${s}.user_focus_groups WHERE actor_id = $1`,
          [actor, g.name],
        );
        if (rows[0]?.taken) return { result: "duplicate" as const };
        if (Number(rows[0]?.n ?? 0) >= FOCUS_GROUPS_CAP) return { result: "cap" as const };
        const ins = await c.query(
          `INSERT INTO ${s}.user_focus_groups (actor_id, name, definition, locations, customers, stats)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb)
           RETURNING ${GROUP_COLS}`,
          [actor, g.name, JSON.stringify(g.definition), g.locations ?? null, g.customers ?? null,
            g.stats ? JSON.stringify(g.stats) : null],
        );
        return { result: "ok" as const, group: ins.rows[0] };
      });
    },
    // A rename moves the group to the top of the list; a notes edit doesn't.
    async updateFocusGroup(actor: string, id: string, patch: { name?: string; notes?: string }): Promise<FocusGroupResult> {
      return inTransaction(db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_NS_ACTOR, actor]);
        const { rows } = await c.query(
          `SELECT bool_or(group_id = $2) AS present, bool_or(group_id <> $2 AND lower(name) = lower($3)) AS taken
           FROM ${s}.user_focus_groups WHERE actor_id = $1`,
          [actor, id, patch.name ?? null],
        );
        if (!rows[0]?.present) return "missing";
        if (patch.name !== undefined && rows[0]?.taken) return "duplicate";
        const notes = patch.notes === undefined ? undefined : patch.notes.trim() || null;
        await c.query(
          `UPDATE ${s}.user_focus_groups
           SET name = COALESCE($3, name),
               notes = CASE WHEN $4 THEN $5 ELSE notes END,
               updated_at = CASE WHEN $3 IS NULL THEN updated_at ELSE now() END
           WHERE actor_id = $1 AND group_id = $2`,
          [actor, id, patch.name ?? null, notes !== undefined, notes ?? null],
        );
        return "ok";
      });
    },
    async getFocusGroupDefinition(actor: string, id: string): Promise<FocusDefinition | null> {
      const { rows } = await db.query(
        `SELECT definition FROM ${s}.user_focus_groups WHERE actor_id = $1 AND group_id = $2`, [actor, id]);
      return (rows[0]?.definition as FocusDefinition | undefined) ?? null;
    },
    async deleteFocusGroup(actor: string, id: string): Promise<void> {
      await db.query(`DELETE FROM ${s}.user_focus_groups WHERE actor_id = $1 AND group_id = $2`, [actor, id]);
    },
  };
}
export type AppStateStore = ReturnType<typeof appStateStore>;

// ------------------------------------------------------------------- routes

type Handler = (actor: string, req: Request, res: Response) => Promise<void>;

// `ready` resolves once migrations have applied; a failed boot migration is
// retried by the next request (see registerAppState).
export function appStateRouter(store: AppStateStore, ready: () => Promise<void>): express.Router {
  const r = express.Router();
  const route = (h: Handler) => async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const actor = actorFrom(req);
    if (!actor) {
      res.status(401).json({ error: "No user identity on the request." });
      return;
    }
    try {
      await withTimeout(ready(), READY_TIMEOUT_MS, "app_state migration");
      await withTimeout(h(actor, req, res), TIMEOUT_MS, "app_state");
    } catch (e) {
      console.error(`[me] ${req.method} ${req.path} error:`, e instanceof Error ? e.message : String(e));
      if (!res.headersSent) res.status(503).json({ error: "Saved state is unavailable." });
    }
  };
  const bad = (res: Response, err: z.ZodError) =>
    res.status(400).json({ error: "Invalid request.", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
  const timed = (res: Response, started: number) => res.setHeader("Server-Timing", `lakebase;dur=${Date.now() - started}`);

  // Everything the client needs at start, in one round trip.
  r.get("/state", route(async (actor, _req, res) => {
    const t = Date.now();
    const [prefs, recents, pins, focusGroups] = await Promise.all([
      store.getPreferences(actor), store.listRecents(actor), store.listPins(actor), store.listFocusGroups(actor),
    ]);
    timed(res, t);
    res.json({ prefs, recents, pins, focusGroups });
  }));
  r.get("/preferences", route(async (actor, _req, res) => {
    const t = Date.now();
    const prefs = await store.getPreferences(actor);
    timed(res, t);
    res.json({ prefs });
  }));
  r.put("/preferences", route(async (actor, req, res) => {
    const p = preferencesBody.safeParse(req.body ?? {});
    if (!p.success) { bad(res, p.error); return; }
    const t = Date.now();
    const prefs = await store.putPreferences(actor, p.data);
    timed(res, t);
    res.json({ prefs });
  }));
  r.get("/recents", route(async (actor, _req, res) => {
    const t = Date.now();
    const items = await store.listRecents(actor);
    timed(res, t);
    res.json({ items });
  }));
  r.post("/recents", route(async (actor, req, res) => {
    const p = entityBody.safeParse(req.body ?? {});
    if (!p.success) { bad(res, p.error); return; }
    const t = Date.now();
    await store.touchRecent(actor, p.data.entity_type, p.data.entity_key, p.data.label);
    timed(res, t);
    res.status(204).end();
  }));
  r.get("/pins", route(async (actor, _req, res) => {
    const t = Date.now();
    const items = await store.listPins(actor);
    timed(res, t);
    res.json({ items });
  }));
  r.put("/pins", route(async (actor, req, res) => {
    const p = entityBody.safeParse(req.body ?? {});
    if (!p.success) { bad(res, p.error); return; }
    const t = Date.now();
    const ok = await store.putPin(actor, p.data.entity_type, p.data.entity_key, p.data.label);
    timed(res, t);
    if (!ok) { res.status(409).json({ error: `Pin limit (${PINS_CAP}) reached.` }); return; }
    res.status(204).end();
  }));
  r.delete("/pins/:entity_type/:entity_key", route(async (actor, req, res) => {
    const p = entityParams.safeParse({ ...req.params });
    if (!p.success) { bad(res, p.error); return; }
    const t = Date.now();
    await store.deletePin(actor, p.data.entity_type, p.data.entity_key);
    timed(res, t);
    res.status(204).end();
  }));
  r.get("/focus-groups", route(async (actor, _req, res) => {
    const t = Date.now();
    const items = await store.listFocusGroups(actor);
    timed(res, t);
    res.json({ items });
  }));
  r.post("/focus-groups", route(async (actor, req, res) => {
    const p = focusGroupBody.safeParse(req.body ?? {});
    if (!p.success) { bad(res, p.error); return; }
    const t = Date.now();
    const out = await store.createFocusGroup(actor, p.data);
    timed(res, t);
    if (out.result !== "ok") {
      res.status(409).json(out.result === "duplicate"
        ? { error: `You already have a focus group named "${p.data.name}".`, reason: "duplicate" }
        : { error: `Focus group limit (${FOCUS_GROUPS_CAP}) reached. Delete one first.`, reason: "cap" });
      return;
    }
    res.status(201).json({ group: out.group });
  }));
  r.patch("/focus-groups/:group_id", route(async (actor, req, res) => {
    const id = focusGroupParams.safeParse({ ...req.params });
    if (!id.success) { bad(res, id.error); return; }
    const p = focusGroupPatch.safeParse(req.body ?? {});
    if (!p.success) { bad(res, p.error); return; }
    const t = Date.now();
    const out = await store.updateFocusGroup(actor, id.data.group_id, p.data);
    timed(res, t);
    if (out === "missing") { res.status(404).json({ error: "No such focus group." }); return; }
    if (out === "duplicate") { res.status(409).json({ error: `You already have a focus group named "${p.data.name}".`, reason: "duplicate" }); return; }
    res.status(204).end();
  }));
  // The SQL that returns the group's members, for reading (focusGroupSql.ts).
  r.get("/focus-groups/:group_id/sql", route(async (actor, req, res) => {
    const id = focusGroupParams.safeParse({ ...req.params });
    if (!id.success) { bad(res, id.error); return; }
    const t = Date.now();
    const raw = await store.getFocusGroupDefinition(actor, id.data.group_id);
    timed(res, t);
    if (!raw) { res.status(404).json({ error: "No such focus group." }); return; }
    const def = focusDefinition.safeParse(raw);
    if (!def.success) { res.status(422).json({ error: "This focus group's definition can't be read." }); return; }
    res.json({ sql: focusGroupSql(def.data, resolveCatalog(), resolveSchema()) });
  }));
  r.delete("/focus-groups/:group_id", route(async (actor, req, res) => {
    const id = focusGroupParams.safeParse({ ...req.params });
    if (!id.success) { bad(res, id.error); return; }
    const t = Date.now();
    await store.deleteFocusGroup(actor, id.data.group_id);
    timed(res, t);
    res.status(204).end();
  }));
  // Anything else under /api/me is a JSON 404, not the SPA's HTML.
  r.use((_req, res) => { res.status(404).json({ error: "Not found." }); });
  return r;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Boot: migrate (logged, never fatal: a failure leaves the routes returning
// 503 and retrying the migration per request), then daily recents cleanup.
export function registerAppState(appkit: { lakebase: Db; server: { extend(fn: (app: Application) => void): void } }): void {
  const db = appkit.lakebase;
  let readyP: Promise<void> | null = null;
  const ready = () => {
    readyP ??= migrate(db).then(
      (applied) => { if (applied.length) console.log(`[me] app_state migrations applied: ${applied.join(", ")}`); },
      (e) => { readyP = null; throw e; },
    );
    return readyP;
  };
  ready().catch((e) => console.error("[me] app_state migration failed at boot (will retry):", e instanceof Error ? e.message : String(e)));

  const sweep = () =>
    ready().then(() => cleanupRecents(db))
      .then((n) => { if (n) console.log(`[me] removed ${n} expired recents`); })
      .catch((e) => console.error("[me] recents cleanup failed:", e instanceof Error ? e.message : String(e)));
  void sweep();
  setInterval(sweep, DAY_MS).unref();

  const router = appStateRouter(appStateStore(db), ready);
  appkit.server.extend((app) => { app.use("/api/me", router); });
  console.log("[me] /api/me routes on");
}
