// app_state against a real Lakebase: CRUD round trip per table, per-actor isolation, the recents cap under
// concurrency, the migration ledger upgrading from a prior version, and
// retention. Each run uses a scratch schema (app_state_it_<random>) that it
// drops afterwards; it never touches the app's own app_state schema.
//
// Skipped unless APP_STATE_IT_PGHOST / _PGUSER / _PGPASSWORD are set, e.g. for
// a dev project (replace <project> and <profile>):
//   EP=projects/<project>/branches/production/endpoints/primary
//   APP_STATE_IT_PGHOST=$(databricks postgres get-endpoint $EP -p <profile> -o json | jq -r .status.hosts.host) \
//   APP_STATE_IT_PGUSER=$(databricks current-user me -p <profile> -o json | jq -r .userName) \
//   APP_STATE_IT_PGPASSWORD=$(databricks postgres generate-database-credential $EP -p <profile> -o json | jq -r .token) \
//   npm run test:integration -- appState
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FOCUS_GROUPS_CAP, MIGRATIONS, RECENTS_CAP, appStateStore, cleanupRecents, migrate, type Db } from "../../server/appState";

const host = process.env.APP_STATE_IT_PGHOST;
const enabled = Boolean(host && process.env.APP_STATE_IT_PGUSER && process.env.APP_STATE_IT_PGPASSWORD);
const schema = `app_state_it_${Math.random().toString(36).slice(2, 10)}`;

describe.skipIf(!enabled)("app_state on Lakebase", () => {
  let pool: pg.Pool;
  let db: Db;

  beforeAll(async () => {
    pool = new pg.Pool({
      host, user: process.env.APP_STATE_IT_PGUSER, password: process.env.APP_STATE_IT_PGPASSWORD,
      database: process.env.APP_STATE_IT_PGDATABASE ?? "databricks_postgres", ssl: { rejectUnauthorized: true }, max: 10,
    });
    db = pool as unknown as Db;
  });
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool?.end();
  });

  it("upgrades from a prior schema version through the ledger, then is a no-op", async () => {
    const probe = { version: 99, name: "it-only probe column", sql: (s: string) => [`ALTER TABLE ${s}.user_pins ADD COLUMN it_probe int`] };
    const later = MIGRATIONS.filter((m) => m.version > 1).map((m) => m.version);
    expect(await migrate(db, schema, MIGRATIONS.filter((m) => m.version === 1))).toEqual([1]);
    expect(await migrate(db, schema, [...MIGRATIONS, probe])).toEqual([...later, 99]);
    expect(await migrate(db, schema, [...MIGRATIONS, probe])).toEqual([]);
    const { rows } = await pool.query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`);
    expect(rows.map((r) => r.version)).toEqual([1, ...later, 99]);
    const col = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'user_pins' AND column_name = 'it_probe'", [schema]);
    expect(col.rowCount).toBe(1);
  });

  it("concurrent migrations apply each version exactly once", async () => {
    const s2 = `${schema}_c`;
    try {
      const results = await Promise.all(Array.from({ length: 4 }, () => migrate(db, s2)));
      expect(results.flat()).toEqual(MIGRATIONS.map((m) => m.version));
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${s2}" CASCADE`);
    }
  });

  it("round-trips preferences, recents and pins, isolated per actor", async () => {
    const store = appStateStore(db, schema);
    const a = "1001@1", b = "1002@1";
    expect(await store.getPreferences(a)).toEqual({});
    await store.putPreferences(a, { theme: "light" });
    expect(await store.putPreferences(a, { navCollapsed: true })).toEqual({ theme: "light", navCollapsed: true });
    expect(await store.getPreferences(b)).toEqual({});

    await store.touchRecent(a, "premise", "p-1", "1 Main St");
    await store.touchRecent(a, "customer", "c-1", "Jane Doe");
    await store.touchRecent(a, "premise", "p-1", null); // re-open: moves to top, keeps label
    const ra = await store.listRecents(a);
    expect(ra.map((r) => [r.entity_type, r.entity_key, r.label])).toEqual([["premise", "p-1", "1 Main St"], ["customer", "c-1", "Jane Doe"]]);
    expect(await store.listRecents(b)).toEqual([]);

    expect(await store.putPin(a, "owner", "o-1", "Acme Rentals")).toBe(true);
    expect(await store.putPin(b, "owner", "o-1", null)).toBe(true);
    expect((await store.listPins(a)).map((p) => [p.entity_key, p.label])).toEqual([["o-1", "Acme Rentals"]]);
    await store.deletePin(a, "owner", "o-1");
    expect(await store.listPins(a)).toEqual([]);
    expect((await store.listPins(b)).length).toBe(1); // b's pin untouched
  });

  it("saves, lists, renames and deletes focus groups, per actor, with unique names and a cap", async () => {
    const store = appStateStore(db, schema);
    const a = "4001@1", b = "4002@1";
    const def = { kind: "hexes" as const, resolution: 8, cells: ["882a100d2dfffff"], grain: "customer" as const };
    const made = await store.createFocusGroup(a, { name: "Downtown", definition: def, locations: 120, customers: 98 });
    expect(made.result).toBe("ok");
    const id = made.result === "ok" ? String(made.group.group_id) : "";
    expect((await store.createFocusGroup(a, { name: "downtown", definition: def })).result).toBe("duplicate");
    expect((await store.createFocusGroup(b, { name: "Downtown", definition: def })).result).toBe("ok");
    const [g] = await store.listFocusGroups(a);
    expect([g.name, g.definition, g.locations, g.customers]).toEqual(["Downtown", def, 120, 98]);
    expect(await store.updateFocusGroup(b, id, { name: "Mine now" })).toBe("missing"); // another actor's group
    expect(await store.updateFocusGroup(a, id, { name: "Loop" })).toBe("ok");
    expect(await store.updateFocusGroup(a, id, { name: "loop" })).toBe("ok"); // its own name, re-cased
    expect(await store.updateFocusGroup(a, id, { notes: "Feeder 12 area" })).toBe("ok");
    expect((await store.listFocusGroups(a))[0].notes).toBe("Feeder 12 area");
    expect(await store.updateFocusGroup(a, id, { notes: "" })).toBe("ok");
    expect((await store.listFocusGroups(a))[0].notes).toBeNull();
    expect(await store.getFocusGroupDefinition(a, id)).toEqual(def);
    expect(await store.getFocusGroupDefinition(b, id)).toBeNull();
    await store.deleteFocusGroup(b, id); // not b's: no effect
    expect((await store.listFocusGroups(a)).map((x) => x.name)).toEqual(["loop"]);
    await store.deleteFocusGroup(a, id);
    expect(await store.listFocusGroups(a)).toEqual([]);

    const c = "4003@1";
    const outs = await Promise.all(Array.from({ length: FOCUS_GROUPS_CAP + 5 }, (_, i) =>
      store.createFocusGroup(c, { name: `g${i}`, definition: { kind: "sql", sql: "SELECT customer_id FROM t" } })));
    expect(outs.filter((o) => o.result === "ok")).toHaveLength(FOCUS_GROUPS_CAP);
    expect(outs.filter((o) => o.result === "cap")).toHaveLength(5);
  });

  it("caps recents at 50 per actor under concurrent opens", async () => {
    const store = appStateStore(db, schema);
    const actor = "2001@1";
    await Promise.all(Array.from({ length: RECENTS_CAP + 15 }, (_, i) => store.touchRecent(actor, "premise", `p-${i}`, null)));
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${schema}".user_recent_entities WHERE actor_id = $1`, [actor]);
    expect(rows[0].n).toBe(RECENTS_CAP);
    expect((await store.listRecents(actor)).length).toBe(RECENTS_CAP);
  });

  it("retention deletes expired recents only", async () => {
    const actor = "3001@1";
    const store = appStateStore(db, schema);
    await store.touchRecent(actor, "premise", "fresh", null);
    await store.touchRecent(actor, "premise", "old", null);
    await store.putPin(actor, "premise", "old", null);
    await pool.query(
      `UPDATE "${schema}".user_recent_entities SET viewed_at = now() - interval '91 days' WHERE actor_id = $1 AND entity_key = 'old'`, [actor]);
    expect((await store.listRecents(actor)).map((r) => r.entity_key)).toEqual(["fresh"]); // hidden before cleanup
    expect(await cleanupRecents(db, schema)).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query(`SELECT entity_key FROM "${schema}".user_recent_entities WHERE actor_id = $1`, [actor]);
    expect(rows.map((r) => r.entity_key)).toEqual(["fresh"]);
    expect((await store.listPins(actor)).length).toBe(1); // pins are not subject to retention
  });
});
