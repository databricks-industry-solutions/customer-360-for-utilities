// app_state (server/appState.ts): validation, actor identity, route behaviour
// and the SQL/transaction shape. Postgres is faked; the real round trips are
// in tests/integration/appState.integration.test.ts.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express, { type Request } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FOCUS_GROUPS_CAP, FOCUS_GROUP_MAX_CELLS, MIGRATIONS, PINS_CAP, RECENTS_CAP, actorFrom, appStateRouter, appStateStore, checkSchema,
  entityBody, focusGroupBody, migrate, preferencesBody, type AppStateStore, type Db,
} from "../../server/appState";

// A fake pool recording every statement, with per-pattern canned results.
function fakeDb(results: Array<[RegExp, Record<string, unknown>[]]> = [], fail?: RegExp) {
  const log: string[] = [];
  const run = async (text: string, params?: unknown[]) => {
    log.push(text.replace(/\s+/g, " ").trim() + (params ? ` ${JSON.stringify(params)}` : ""));
    if (fail?.test(text)) throw new Error("boom");
    const hit = results.find(([re]) => re.test(text));
    return { rows: hit ? hit[1] : [], rowCount: 0 };
  };
  const released = vi.fn();
  const db: Db = { query: run, connect: async () => ({ query: run, release: released }) };
  return { db, log, released };
}

describe("validation", () => {
  it("accepts a well-formed entity", () => {
    expect(entityBody.safeParse({ entity_type: "premise", entity_key: "000458fd-9678-414b-90e7-b010506654ad", label: "1 Main St" }).success).toBe(true);
  });
  it("turns a blank label into null instead of rejecting", () => {
    const r = entityBody.safeParse({ entity_type: "customer", entity_key: "abc", label: "   " });
    expect(r.success && r.data.label).toBe(null);
  });
  it.each([
    [{ entity_type: "meter", entity_key: "abc" }],
    [{ entity_type: "premise", entity_key: "" }],
    [{ entity_type: "premise", entity_key: "x' OR '1'='1" }],
    [{ entity_type: "premise", entity_key: "a".repeat(65) }],
    [{ entity_type: "premise", entity_key: "abc", label: "x".repeat(201) }],
    [{ entity_type: "premise", entity_key: "abc", actor_id: "someone-else" }],
  ])("rejects entity %j", (b) => {
    expect(entityBody.safeParse(b).success).toBe(false);
  });
  it("rejects unknown preference keys, a client actor and bad values", () => {
    expect(preferencesBody.safeParse({ theme: "light", navCollapsed: true }).success).toBe(true);
    expect(preferencesBody.safeParse({ actor_id: "x" }).success).toBe(false);
    expect(preferencesBody.safeParse({ theme: "blue" }).success).toBe(false);
    expect(preferencesBody.safeParse({ fontSize: 12 }).success).toBe(false);
  });
  it.each([
    [{ kind: "sql", sql: "WITH a AS (SELECT 1) SELECT customer_id FROM a" }],
    [{ kind: "sql", sql: "SELECT customer_id FROM t", sqlSig: "A".repeat(43) }],
    [{ kind: "filters", filters: { customerClasses: "residential", issueFlags: "" } }],
    [{ kind: "hexes", resolution: 9, cells: ["892a100d2c3ffff"], grain: "premise" }],
    [{ kind: "shape", polygon: [[-87.9, 41.9], [-87.8, 41.9], [-87.8, 42]], grain: null, filters: { usageBands: "high" } }],
  ])("accepts focus-group definition %j", (definition) => {
    expect(focusGroupBody.safeParse({ name: " Downtown ", definition, locations: 10, customers: 8 }).success).toBe(true);
  });
  it.each([
    [{ kind: "sql", sql: "DELETE FROM app_focus_set" }],
    [{ kind: "sql", sql: "SELECT 1", extra: true }],
    [{ kind: "sql", sql: "SELECT 1", sqlSig: "not a signature" }],
    [{ kind: "filters", filters: { customerClasses: "x'; DROP TABLE t; --" } }],
    [{ kind: "hexes", resolution: 10, cells: ["892a100d2c3ffff"] }],
    [{ kind: "hexes", resolution: 8, cells: ["not-a-cell"] }],
    [{ kind: "hexes", resolution: 8, cells: Array(FOCUS_GROUP_MAX_CELLS + 1).fill("8") }],
    [{ kind: "shape", polygon: [[-87.9, 41.9], [-87.8, 41.9]] }],
    [{ kind: "shape", polygon: [[-200, 41.9], [-87.8, 41.9], [-87.8, 42]] }],
    [{ kind: "rows", rows: "AAAA" }],
  ])("rejects focus-group definition %j", (definition) => {
    expect(focusGroupBody.safeParse({ name: "g", definition }).success).toBe(false);
  });
  it("rejects a blank or long focus-group name and a client actor", () => {
    const definition = { kind: "sql", sql: "SELECT 1" };
    expect(focusGroupBody.safeParse({ name: "  ", definition }).success).toBe(false);
    expect(focusGroupBody.safeParse({ name: "x".repeat(81), definition }).success).toBe(false);
    expect(focusGroupBody.safeParse({ name: "g", definition, actor_id: "victim" }).success).toBe(false);
  });
  it.each(["", "App_State", 'x"; DROP', "a-b"])("rejects schema %j", (s) => {
    expect(() => checkSchema(s)).toThrow(/invalid app_state schema/);
  });
});

describe("actorFrom", () => {
  const req = (h: Record<string, unknown>) => ({ headers: h }) as unknown as Request;
  beforeEach(() => vi.unstubAllEnvs());
  it("uses x-forwarded-user, never x-forwarded-email", () => {
    expect(actorFrom(req({ "x-forwarded-user": "1@2", "x-forwarded-email": "a@b.c" }))).toBe("1@2");
    vi.stubEnv("NODE_ENV", "production");
    expect(actorFrom(req({ "x-forwarded-email": "a@b.c" }))).toBeNull();
  });
  it("has a fixed local actor only in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(actorFrom(req({}))).toBe("local-dev");
  });
});

describe("migrate", () => {
  it("applies pending migrations once, under a lock, in one transaction", async () => {
    const { db, log, released } = fakeDb([[/SELECT version FROM/, []]]);
    expect(await migrate(db, "app_state_t")).toEqual(MIGRATIONS.map((m) => m.version));
    expect(log[0]).toBe("BEGIN");
    expect(log[1]).toMatch(/pg_advisory_xact_lock/);
    expect(log.some((l) => l.startsWith('CREATE SCHEMA IF NOT EXISTS "app_state_t"'))).toBe(true);
    expect(log.filter((l) => l.startsWith('INSERT INTO "app_state_t".schema_migrations'))).toHaveLength(MIGRATIONS.length);
    expect(log.at(-1)).toBe("COMMIT");
    expect(released).toHaveBeenCalledOnce();
  });
  it("skips applied versions", async () => {
    const { db, log } = fakeDb([[/SELECT version FROM/, MIGRATIONS.map((m) => ({ version: m.version }))]]);
    expect(await migrate(db, "app_state_t")).toEqual([]);
    expect(log.some((l) => l.startsWith("CREATE TABLE \"app_state_t\".user_"))).toBe(false);
  });
  it("rolls back on failure", async () => {
    const { db, log, released } = fakeDb([[/SELECT version FROM/, []]], /CREATE TABLE "app_state_t".user_pins/);
    await expect(migrate(db, "app_state_t")).rejects.toThrow("boom");
    expect(log.at(-1)).toBe("ROLLBACK");
    expect(log).not.toContain("COMMIT");
    expect(released).toHaveBeenCalledOnce();
  });
});

describe("store", () => {
  it("touchRecent upserts and trims to the cap in one locked transaction", async () => {
    const { db, log } = fakeDb();
    await appStateStore(db, "s").touchRecent("1@2", "premise", "p-1", undefined);
    expect(log[0]).toBe("BEGIN");
    expect(log[1]).toMatch(/pg_advisory_xact_lock.*"1@2"/);
    expect(log[2]).toMatch(/^INSERT INTO "s".user_recent_entities .* \["1@2","premise","p-1",null\]$/);
    expect(log[3]).toMatch(new RegExp(`^DELETE FROM "s".user_recent_entities .*OFFSET \\$2.* \\["1@2",${RECENTS_CAP}\\]$`));
    expect(log[4]).toBe("COMMIT");
  });
  it("putPin refuses a new pin at the cap but allows relabelling an existing one", async () => {
    const atCap = fakeDb([[/count\(\*\)/, [{ n: PINS_CAP, present: false }]]]);
    expect(await appStateStore(atCap.db, "s").putPin("a", "owner", "o-1", null)).toBe(false);
    expect(atCap.log.some((l) => l.startsWith("INSERT"))).toBe(false);
    const existing = fakeDb([[/count\(\*\)/, [{ n: PINS_CAP, present: true }]]]);
    expect(await appStateStore(existing.db, "s").putPin("a", "owner", "o-1", "Acme")).toBe(true);
  });
  it("createFocusGroup checks name and cap under the actor lock before inserting", async () => {
    const dup = fakeDb([[/count\(\*\)/, [{ n: 1, taken: true }]]]);
    const def = { kind: "sql" as const, sql: "SELECT 1" };
    expect((await appStateStore(dup.db, "s").createFocusGroup("a", { name: "G", definition: def })).result).toBe("duplicate");
    expect(dup.log[1]).toMatch(/pg_advisory_xact_lock/);
    expect(dup.log.some((l) => l.startsWith("INSERT"))).toBe(false);
    const full = fakeDb([[/count\(\*\)/, [{ n: FOCUS_GROUPS_CAP, taken: false }]]]);
    expect((await appStateStore(full.db, "s").createFocusGroup("a", { name: "G", definition: def })).result).toBe("cap");
    const ok = fakeDb([[/count\(\*\)/, [{ n: 0, taken: false }]], [/RETURNING group_id/, [{ group_id: "u", name: "G" }]]]);
    expect(await appStateStore(ok.db, "s").createFocusGroup("a", { name: "G", definition: def, locations: 3 }))
      .toEqual({ result: "ok", group: { group_id: "u", name: "G" } });
    expect(ok.log.find((l) => l.startsWith("INSERT"))).toMatch(/\["a","G","\{\\"kind\\":\\"sql\\",\\"sql\\":\\"SELECT 1\\"\}",3,null,null\]$/);
  });
  it("updateFocusGroup reports a missing group and a taken name", async () => {
    const missing = fakeDb([[/bool_or/, [{ present: false, taken: false }]]]);
    expect(await appStateStore(missing.db, "s").updateFocusGroup("a", "u", { name: "N" })).toBe("missing");
    const taken = fakeDb([[/bool_or/, [{ present: true, taken: true }]]]);
    expect(await appStateStore(taken.db, "s").updateFocusGroup("a", "u", { name: "N" })).toBe("duplicate");
    expect(taken.log.some((l) => l.trim().startsWith("UPDATE"))).toBe(false);
  });
  it("updateFocusGroup sets notes without renaming (a blank write-up clears it)", async () => {
    const ok = fakeDb([[/bool_or/, [{ present: true, taken: null }]]]);
    expect(await appStateStore(ok.db, "s").updateFocusGroup("a", "u", { notes: "  Worth a call  " })).toBe("ok");
    expect(ok.log.find((l) => l.trim().startsWith("UPDATE"))).toMatch(/\["a","u",null,true,"Worth a call"\]$/);
    const cleared = fakeDb([[/bool_or/, [{ present: true, taken: null }]]]);
    await appStateStore(cleared.db, "s").updateFocusGroup("a", "u", { notes: "   " });
    expect(cleared.log.find((l) => l.trim().startsWith("UPDATE"))).toMatch(/\["a","u",null,true,null\]$/);
    const renamed = fakeDb([[/bool_or/, [{ present: true, taken: false }]]]);
    await appStateStore(renamed.db, "s").updateFocusGroup("a", "u", { name: "N" });
    expect(renamed.log.find((l) => l.trim().startsWith("UPDATE"))).toMatch(/\["a","u","N",false,null\]$/);
  });
  it("binds every value", async () => {
    const { db, log } = fakeDb();
    await appStateStore(db, "s").deletePin("a", "customer", "c-1");
    expect(log[0]).toMatch(/WHERE actor_id = \$1 AND entity_type = \$2 AND entity_key = \$3 \["a","customer","c-1"\]$/);
  });
});

describe("routes", () => {
  let server: Server;
  let base: string;
  const store = {
    getPreferences: vi.fn(), putPreferences: vi.fn(), listRecents: vi.fn(), touchRecent: vi.fn(),
    listPins: vi.fn(), putPin: vi.fn(), deletePin: vi.fn(),
    listFocusGroups: vi.fn(), createFocusGroup: vi.fn(), updateFocusGroup: vi.fn(), getFocusGroupDefinition: vi.fn(), deleteFocusGroup: vi.fn(),
  } satisfies Record<keyof AppStateStore, unknown>;
  let ready: () => Promise<void> = async () => {};

  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "production");
    const app = express();
    app.use(express.json());
    app.use("/api/me", appStateRouter(store as unknown as AppStateStore, () => ready()));
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/me`;
  });
  afterAll(() => { server.close(); vi.unstubAllEnvs(); });
  beforeEach(() => { Object.values(store).forEach((f) => f.mockReset()); ready = async () => {}; });

  const call = (path: string, init: RequestInit = {}, user: string | null = "111@222") =>
    fetch(base + path, {
      ...init,
      headers: { "content-type": "application/json", ...(user ? { "x-forwarded-user": user } : {}), ...(init.headers ?? {}) },
    });

  it("401s without the proxy identity", async () => {
    expect((await call("/recents", {}, null)).status).toBe(401);
    expect(store.listRecents).not.toHaveBeenCalled();
  });
  it("keys every call on the header actor", async () => {
    store.listRecents.mockResolvedValue([{ entity_type: "premise", entity_key: "p" }]);
    const r = await call("/recents");
    expect(r.status).toBe(200);
    expect(r.headers.get("server-timing")).toMatch(/^lakebase;dur=\d+$/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({ items: [{ entity_type: "premise", entity_key: "p" }] });
    expect(store.listRecents).toHaveBeenCalledWith("111@222");
  });
  it("400s a client-supplied actor without touching the store", async () => {
    const r = await call("/recents", { method: "POST", body: JSON.stringify({ entity_type: "premise", entity_key: "p", actor_id: "victim" }) });
    expect(r.status).toBe(400);
    expect(store.touchRecent).not.toHaveBeenCalled();
  });
  it("returns prefs, recents and pins in one /state call", async () => {
    store.getPreferences.mockResolvedValue({ theme: "dark" });
    store.listRecents.mockResolvedValue([]);
    store.listPins.mockResolvedValue([{ entity_type: "owner", entity_key: "o" }]);
    store.listFocusGroups.mockResolvedValue([{ group_id: "u", name: "G" }]);
    const r = await call("/state");
    expect(await r.json()).toEqual({
      prefs: { theme: "dark" }, recents: [], pins: [{ entity_type: "owner", entity_key: "o" }], focusGroups: [{ group_id: "u", name: "G" }],
    });
    expect(store.listFocusGroups).toHaveBeenCalledWith("111@222");
    expect(store.listPins).toHaveBeenCalledWith("111@222");
  });
  it("records a recent", async () => {
    const r = await call("/recents", { method: "POST", body: JSON.stringify({ entity_type: "customer", entity_key: "c-1", label: "Jane" }) });
    expect(r.status).toBe(204);
    expect(store.touchRecent).toHaveBeenCalledWith("111@222", "customer", "c-1", "Jane");
  });
  it("merges preferences", async () => {
    store.putPreferences.mockResolvedValue({ theme: "light", navCollapsed: true });
    const r = await call("/preferences", { method: "PUT", body: JSON.stringify({ theme: "light" }) });
    expect(await r.json()).toEqual({ prefs: { theme: "light", navCollapsed: true } });
    expect(store.putPreferences).toHaveBeenCalledWith("111@222", { theme: "light" });
  });
  it("pins, 409s at the cap, and unpins", async () => {
    store.putPin.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const body = JSON.stringify({ entity_type: "owner", entity_key: "o-1" });
    expect((await call("/pins", { method: "PUT", body })).status).toBe(204);
    expect((await call("/pins", { method: "PUT", body })).status).toBe(409);
    expect((await call("/pins/owner/o-1", { method: "DELETE" })).status).toBe(204);
    expect(store.deletePin).toHaveBeenCalledWith("111@222", "owner", "o-1");
    expect((await call("/pins/meter/o-1", { method: "DELETE" })).status).toBe(400);
  });
  it("saves, renames and deletes focus groups, with 409s and 400s", async () => {
    const id = "6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7";
    const body = (name: string) => JSON.stringify({ name, definition: { kind: "sql", sql: "SELECT customer_id FROM t" }, locations: 5, customers: 4 });
    store.createFocusGroup
      .mockResolvedValueOnce({ result: "ok", group: { group_id: id, name: "G" } })
      .mockResolvedValueOnce({ result: "duplicate" })
      .mockResolvedValueOnce({ result: "cap" });
    const made = await call("/focus-groups", { method: "POST", body: body("G") });
    expect(made.status).toBe(201);
    expect(await made.json()).toEqual({ group: { group_id: id, name: "G" } });
    expect(store.createFocusGroup).toHaveBeenCalledWith("111@222", {
      name: "G", definition: { kind: "sql", sql: "SELECT customer_id FROM t" }, locations: 5, customers: 4,
    });
    expect((await (await call("/focus-groups", { method: "POST", body: body("G") })).json()).reason).toBe("duplicate");
    expect((await (await call("/focus-groups", { method: "POST", body: body("H") })).json()).reason).toBe("cap");
    expect((await call("/focus-groups", { method: "POST", body: JSON.stringify({ name: "G", definition: { kind: "rows" } }) })).status).toBe(400);

    store.updateFocusGroup.mockResolvedValueOnce("ok").mockResolvedValueOnce("missing").mockResolvedValueOnce("duplicate");
    const patch = (b: unknown, gid = id) => call(`/focus-groups/${gid}`, { method: "PATCH", body: JSON.stringify(b) });
    expect((await patch({ name: "New" })).status).toBe(204);
    expect(store.updateFocusGroup).toHaveBeenCalledWith("111@222", id, { name: "New" });
    expect((await patch({ name: "New" })).status).toBe(404);
    expect((await patch({ name: "New" })).status).toBe(409);
    expect((await patch({ name: "New" }, "not-a-uuid")).status).toBe(400);
    store.updateFocusGroup.mockResolvedValueOnce("ok");
    expect((await patch({ notes: "Call them" })).status).toBe(204);
    expect(store.updateFocusGroup).toHaveBeenLastCalledWith("111@222", id, { notes: "Call them" });
    expect((await patch({})).status).toBe(400);
    expect((await patch({ notes: "x".repeat(4001) })).status).toBe(400);

    const stats = { residential: 3, paymentStressed: 1, sampleSize: 4, avgMonthlyKwh: 712.5, topThemes: [{ theme: "billing_dispute", n: 2 }] };
    store.createFocusGroup.mockResolvedValueOnce({ result: "ok", group: { group_id: id, name: "S" } });
    const withStats = JSON.stringify({ name: "S", definition: { kind: "sql", sql: "SELECT 1" }, stats });
    expect((await call("/focus-groups", { method: "POST", body: withStats })).status).toBe(201);
    expect(store.createFocusGroup).toHaveBeenLastCalledWith("111@222", { name: "S", definition: { kind: "sql", sql: "SELECT 1" }, stats });
    const badStats = JSON.stringify({ name: "S", definition: { kind: "sql", sql: "SELECT 1" }, stats: { topThemes: [{ theme: "x'); DROP", n: 1 }] } });
    expect((await call("/focus-groups", { method: "POST", body: badStats })).status).toBe(400);

    vi.stubEnv("DATABRICKS_CATALOG", "cat");
    vi.stubEnv("DATABRICKS_SCHEMA", "sch");
    store.getFocusGroupDefinition.mockResolvedValueOnce({ kind: "filters", filters: { customerClasses: "residential" } }).mockResolvedValueOnce(null);
    const sqlRes = await call(`/focus-groups/${id}/sql`);
    expect(sqlRes.status).toBe(200);
    expect((await sqlRes.json()).sql).toMatch(/FROM cat\.sch\.dim_customer c\nWHERE 1=1\n  AND c\.customer_class IN \('residential'\)/);
    expect((await call(`/focus-groups/${id}/sql`)).status).toBe(404);

    expect((await call(`/focus-groups/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(store.deleteFocusGroup).toHaveBeenCalledWith("111@222", id);
  });
  it("503s on a store error or a failed migration, JSON 404s an unknown path", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    store.listPins.mockRejectedValue(new Error("ECONNRESET"));
    expect((await call("/pins")).status).toBe(503);
    ready = () => Promise.reject(new Error("migration failed"));
    expect((await call("/preferences")).status).toBe(503);
    expect(store.getPreferences).not.toHaveBeenCalled();
    const nf = await call("/nope");
    expect(nf.status).toBe(404);
    expect(await nf.json()).toEqual({ error: "Not found." });
  });
});
