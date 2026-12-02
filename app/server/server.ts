import { createApp, server, analytics, lakebase } from "@databricks/appkit";
import { geniePlugin } from "./geniePlugin";
import { focusPlugin } from "./focusPlugin";
import { dataModelPlugin } from "./dataModelPlugin";
import { metricsPlugin } from "./metricsPlugin";
import { configPlugin } from "./configPlugin";
import { registerEntityRoutes, type LakebaseQueryable } from "./entityPlugin";
import { registerAppState, type Db } from "./appState";
import { registerFeedback } from "./feedback";
import { registerMapTerritory } from "./mapTerritory";
import { registerBasemap } from "./basemap";
import { registerDemoCast } from "./demoCast";
import { securityHeaders } from "./routeGuards";

// Lakebase loads whenever the app has its postgres resource (LAKEBASE_ENDPOINT,
// app.yaml valueFrom; every target declares it): app state (/api/me) and
// the entity routes (/api/entity/*, /api/health) and the map territory (/api/map/*). statement_timeout makes Postgres cancel a stuck
// query and free its pooled connection. Pool sized per
// replicas × max + 16 (sync) must fit the endpoint's connection budget
// (105 at 0.5 CU).
const withLakebase = Boolean(process.env.LAKEBASE_ENDPOINT);

await createApp({
  plugins: [
    server(), analytics(), geniePlugin(), focusPlugin(), dataModelPlugin(), metricsPlugin(), configPlugin(),
    ...(withLakebase
      ? [lakebase({ pool: { max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 2000 } })]
      : []),
  ],
  async onPluginsReady(appkit) {
    // Submit Feedback uses the warehouse and a UC volume, not Lakebase.
    const appServer = (appkit as unknown as { server: { extend(fn: (app: import("express").Application) => void): void } }).server;
    // Security headers on EVERY response. AppKit applies extensions after the
    // plugin routes, so app.use() here would never run for /api/*; wrapping the
    // app's handler (called per request once listen() starts) covers all of it.
    appServer.extend((app) => {
      const a = app as unknown as { handle: (req: unknown, res: import("express").Response, next?: unknown) => void };
      const handle = a.handle.bind(app);
      a.handle = (req, res, next) =>
        securityHeaders(req as import("express").Request, res, () => handle(req, res, next));
    });
    registerFeedback(appServer);
    // The basemap's tiles, from the basemap volume (not Lakebase).
    registerBasemap(appServer);
    if (!withLakebase) {
      console.warn("[lakebase] no LAKEBASE_ENDPOINT: /api/me and /api/entity/* are off");
      return;
    }
    const kit = appkit as unknown as {
      lakebase: LakebaseQueryable & { pool: Pick<Db, "connect"> };
      server: { extend(fn: (app: import("express").Application) => void): void };
    };
    const db: Db = { query: (t, p) => kit.lakebase.query(t, p), connect: () => kit.lakebase.pool.connect() };
    registerAppState({ lakebase: db, server: kit.server });
    const status = registerEntityRoutes(kit);
    // The browser map's territory, from the same serving schema.
    if (status) registerMapTerritory(kit.server, { db: kit.lakebase, schema: process.env.LAKEBASE_SERVING_SCHEMA ?? "", status });
    // The demo tour's examples, from the same serving schema.
    if (status) registerDemoCast(kit.server, kit.lakebase, process.env.LAKEBASE_SERVING_SCHEMA ?? "");
  },
});
