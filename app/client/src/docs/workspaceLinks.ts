// Links into the Databricks workspace for the Documentation page.
//
// GET /api/config/workspace returns this deployment's ids: what the app has
// from its env (host, catalog, schema, warehouse, Genie space, app name) plus,
// when the build ran with BUNDLE_TARGET / BUNDLE_PROFILE, the bundle's jobs,
// pipelines, MLflow experiment and Lakebase project (`baked`). The doc pages
// refer to assets as `ws:<ref>` links; resolveWs turns a ref into a URL, or
// null when this deployment doesn't know that asset.
//
// Refs: schema · schema/serving · schema/feedback · table/<name> ·
// model/<name> · volume/{feedback,main}/<name> · genie · warehouse · app ·
// experiment · lakebase · job/<bundle key> · pipeline/<bundle key>

export interface BakedEntry { name: string; url: string }
export interface BakedResources {
  target: string;
  jobs: Record<string, BakedEntry>;
  pipelines: Record<string, BakedEntry>;
  experiment: { name: string; id: string } | null;
  lakebase: { name: string; id: string } | null;
}

export interface WorkspaceResources {
  host: string | null;
  workspaceId: string | null;
  catalog: string;
  schema: string;
  servingSchema: string;
  feedbackSchema: string;
  warehouseId: string | null;
  genieSpaceId: string | null;
  appName: string | null;
  baked: BakedResources | null;
}

const enc = encodeURIComponent;

export function resolveWs(ws: WorkspaceResources, ref: string): string | null {
  if (!ws.host) return null;
  const at = (path: string) => `${ws.host}${path}${ws.workspaceId ? `?o=${enc(ws.workspaceId)}` : ""}`;
  const data = (schema: string, rest = "") => at(`/explore/data/${enc(ws.catalog)}/${enc(schema)}${rest}`);
  const [kind, ...parts] = ref.split("/");
  const name = parts.join("/");
  switch (kind) {
    case "schema":
      if (!name) return data(ws.schema);
      if (name === "serving") return data(ws.servingSchema);
      if (name === "feedback") return data(ws.feedbackSchema);
      return null;
    case "table":
      return name ? data(ws.schema, `/${enc(name)}`) : null;
    case "model":
      return name ? at(`/explore/data/models/${enc(ws.catalog)}/${enc(ws.schema)}/${enc(name)}`) : null;
    case "volume":
      if (!parts[1]) return null;
      if (parts[0] === "feedback") return at(`/explore/data/volumes/${enc(ws.catalog)}/${enc(ws.feedbackSchema)}/${enc(parts[1])}`);
      if (parts[0] === "main") return at(`/explore/data/volumes/${enc(ws.catalog)}/${enc(ws.schema)}/${enc(parts[1])}`);
      return null;
    case "genie":
      return ws.genieSpaceId ? at(`/genie/rooms/${enc(ws.genieSpaceId)}`) : null;
    case "warehouse":
      return ws.warehouseId ? at(`/sql/warehouses/${enc(ws.warehouseId)}`) : null;
    case "app":
      return ws.appName ? at(`/apps/${enc(ws.appName)}`) : null;
    case "experiment":
      return ws.baked?.experiment ? at(`/ml/experiments/${enc(ws.baked.experiment.id)}`) : null;
    case "lakebase":
      return ws.baked?.lakebase ? at(`/lakebase/projects/${enc(ws.baked.lakebase.id)}`) : null;
    case "job":
      return ws.baked?.jobs[name]?.url ?? null;
    case "pipeline":
      return ws.baked?.pipelines[name]?.url ?? null;
    default:
      return null;
  }
}

// The table-name prefixes, in the order data flows through them.
export const TIERS: { prefix: string; label: string; blurb: string }[] = [
  { prefix: "raw_", label: "Raw inputs", blurb: "Public downloads and the synthetic stand-ins for a utility's own systems. Replace these to run on your data." },
  { prefix: "dim_", label: "Dimensions", blurb: "Customers, accounts, premises, meters, geography, programs: the things facts are about." },
  { prefix: "fact_", label: "Facts", blurb: "Events and measurements: usage, bills, payments, outages, complaints, surveys." },
  { prefix: "bridge_", label: "Bridges", blurb: "Many-to-many links, such as which accounts serve which premises, and owners." },
  { prefix: "metric_", label: "Metric views", blurb: "Governed metric definitions used by the app, Genie and dashboards." },
  { prefix: "ml_", label: "ML outputs", blurb: "Model features and scored predictions, written back as tables." },
  { prefix: "serving_", label: "Serving", blurb: "Versioned shapes (_v1) built for the app and synced to Lakebase Postgres." },
  { prefix: "app_", label: "App state", blurb: "The tables the app writes in this schema: the focus-set cohort Genie reads, and Submit Feedback (row-filtered to the app, its deployer and the feedback reviewers)." },
  { prefix: "event_log_", label: "Pipeline event logs", blurb: "One per pipeline: every update, flow and data-quality result. Query these when a run misbehaves." },
];

export const OTHER_TIER = { prefix: "other", label: "Helpers and reference", blurb: "Build steps and small lookups the curated tables depend on." };

export function tierOf(table: string): string {
  return TIERS.find((t) => table.startsWith(t.prefix))?.prefix ?? "other";
}

// The target of a doc:/app:/ws:/ask: link as written in the markdown.
// react-markdown percent-encodes link URLs (spaces become %20) before the
// link component sees them.
export function linkTarget(href: string, scheme: string): string {
  const raw = href.slice(scheme.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// The first sentence of a UC comment: up to the first ". " that starts a
// new capitalised sentence (so "e.g. a house" doesn't cut it short).
export function firstSentence(s: string | null): string {
  if (!s) return "";
  const flat = s.replace(/\s+/g, " ").trim();
  const m = flat.match(/^.*?[.!?](?= [A-Z(]|$)/);
  return m ? m[0] : flat;
}
