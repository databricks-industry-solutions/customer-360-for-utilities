// Client-visible app config: small GETs for non-secret runtime values.
//
// The app is built ONCE and the same artifact is deployed to workspaces in
// different auth modes; the mode is a runtime env value on the server
// (DATABRICKS_AUTH_MODE, injected via app.yaml), never compiled in.
//
// This intentionally exposes ONLY non-secret, client-relevant config: the auth
// mode (informational since AppKit 0.90 picks the read identity server-side;
// scripts/perf/latency.py reports it), the SQL warehouse state, and the ids of
// this deployment's workspace assets for the Documentation page.

import { Plugin, toPlugin, type IAppRouter, type PluginManifest } from "@databricks/appkit";
import type { Request, Response } from "express";
import { readFileSync } from "node:fs";
import { resolveSpToken, getWarehouseState, resolveCatalog, resolveHost, resolveSchema, resolveToken } from "./dbx";
import { publicError } from "./routeGuards";
import type { WorkspaceResources, BakedResources } from "../client/src/docs/workspaceLinks";

export type AuthMode = "sp" | "obo";

class ConfigPlugin extends Plugin {
  static manifest = {
    name: "config",
    displayName: "Client config",
    description: "Non-secret runtime config: auth mode, SQL warehouse state, workspace asset ids.",
    resources: { required: [], optional: [] },
  } satisfies PluginManifest<"config">;

  name = "config";

  injectRoutes(router: IAppRouter): void {
    router.get("/client", (_req: Request, res: Response) => {
      const authMode: AuthMode =
        (process.env.DATABRICKS_AUTH_MODE ?? "sp").toLowerCase() === "obo" ? "obo" : "sp";
      // No caching — this is a tiny per-boot fetch and the value is fixed for
      // the life of the process, but a stale CDN/proxy copy across a redeploy
      // that flips modes would be a correctness bug, so mark it uncacheable.
      res.setHeader("Cache-Control", "no-store");
      res.json({ authMode });
    });

    // State of the app's SQL warehouse, for the warehouse-direct routes'
    // cold-start indicator (see dbx.getWarehouseState). Always read as the
    // app's service principal: the warehouses API is disabled for consumer-only
    // viewers (no workspace-access), and the state isn't sensitive.
    router.get("/warehouse", async (req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        const host = resolveHost();
        const token = (await resolveSpToken(host)) ?? (await resolveToken(req, host));
        const warehouseId = process.env.DATABRICKS_WAREHOUSE_ID;
        if (!host || !token || !warehouseId) {
          res.status(500).json({ error: "Workspace auth or DATABRICKS_WAREHOUSE_ID unavailable." });
          return;
        }
        res.json({ state: await getWarehouseState(host, token, warehouseId) });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[config/warehouse] error:", msg);
        res.status(502).json({ error: "Could not read the SQL warehouse state." });
      }
    });

    // Where this deployment's assets live, for the Documentation page: the
    // ids the app already has from its env, plus the jobs / pipelines /
    // experiment / Lakebase project the build read from the bundle (see
    // scripts/workspace-resources.py). Identifiers only, nothing secret.
    router.get("/workspace", (_req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        res.json(workspaceResources());
      } catch (e) {
        console.error("[config] error:", e instanceof Error ? e.message : String(e));
        res.status(500).json({ error: publicError(e) });
      }
    });
  }

  getEndpoints() {
    return { client: "/api/config/client", warehouse: "/api/config/warehouse", workspace: "/api/config/workspace" };
  }
}

export const configPlugin = toPlugin(ConfigPlugin);

let baked: BakedResources | null | undefined;
function readBaked(): BakedResources | null {
  if (baked !== undefined) return baked;
  try {
    baked = JSON.parse(readFileSync("config/workspace-resources.json", "utf8")) as BakedResources;
  } catch {
    baked = null; // not built with BUNDLE_TARGET / BUNDLE_PROFILE, or local dev
  }
  return baked;
}

export function workspaceResources(): WorkspaceResources {
  const schema = resolveSchema();
  return {
    host: resolveHost() ?? null,
    workspaceId: process.env.DATABRICKS_WORKSPACE_ID || null,
    catalog: resolveCatalog(),
    schema,
    servingSchema: process.env.LAKEBASE_SERVING_SCHEMA || schema,
    feedbackSchema: process.env.FEEDBACK_SCHEMA || schema,
    warehouseId: process.env.DATABRICKS_WAREHOUSE_ID || null,
    genieSpaceId: process.env.DATABRICKS_GENIE_SPACE_ID || null,
    appName: process.env.DATABRICKS_APP_NAME || null,
    baked: readBaked(),
  };
}
