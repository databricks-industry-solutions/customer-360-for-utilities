import { useEffect, useMemo, useState } from "react";
import { ExternalLink } from "lucide-react";
import { OTHER_TIER, TIERS, firstSentence, resolveWs, tierOf, type WorkspaceResources } from "./workspaceLinks";

// "Where everything lives": every workspace asset this deployment uses, as
// links. Ids come from GET /api/config/workspace (see workspaceLinks.ts); the
// table list from GET /api/data-model/tables.

interface Asset { ref: string; label: string; what: string }

const SECTIONS: { title: string; assets: Asset[] }[] = [
  {
    title: "Jobs",
    assets: [
      { ref: "job/customer_360_job", label: "Master job", what: "Runs everything in order: downloads, synthetic data, the curated pipeline, checks, comments, metric views, the three models, and the Lakebase refresh." },
      { ref: "job/lakebase_refresh", label: "Lakebase refresh", what: "Rebuilds the serving tables, checks them and syncs them to Lakebase. The master job's last task; run it alone after a serving-only change." },
      { ref: "job/app_genie_space", label: "Genie space setup", what: "Creates or updates the Ask the Map space from the repo's definition and grants the app access. Replaces edits made in the Genie UI." },
      { ref: "job/app_focus_set_setup", label: "Focus-set setup", what: "Creates app_focus_set, the table that carries the map's focus cohort to Genie. Run once per target." },
      { ref: "job/app_focus_set_ttl", label: "Focus-set cleanup", what: "Daily: removes expired focus cohorts." },
      { ref: "job/app_feedback_setup", label: "Feedback setup", what: "Creates the feedback table and screenshot volume. Run once per target." },
      { ref: "job/app_feedback_sweep", label: "Feedback cleanup", what: "Daily: deletes feedback past its 90-day retention." },
      { ref: "job/basemap_refresh", label: "Basemap refresh", what: "Cuts the map's basemap for the territory from OpenStreetMap data (Protomaps). Monthly; run once per target." },
    ],
  },
  {
    title: "Pipelines",
    assets: [
      { ref: "pipeline/ingest_counties", label: "Counties", what: "Census county boundaries for the territory." },
      { ref: "pipeline/ingest_data", label: "Public data", what: "Building footprints, hourly weather and reference load shapes." },
      { ref: "pipeline/synthetic", label: "Synthetic sources", what: "Generates the stand-ins for billing, metering, CRM, outage and survey systems as raw_* tables." },
      { ref: "pipeline/curated", label: "Curated model", what: "Builds the dim_, fact_ and bridge_ tables, with their foreign keys." },
      { ref: "pipeline/ml_features", label: "ML features", what: "One feature table per model." },
      { ref: "pipeline/pipe_serving", label: "Serving tables", what: "The serving_* shapes the app reads, before they're synced to Lakebase." },
    ],
  },
  {
    title: "Models",
    assets: [
      { ref: "model/ml_complaint_predictor", label: "Complaint predictor", what: "Chance of a complaint in the next 30 days, overall and for billing, outage, payment and service." },
      { ref: "model/ml_pv_detector", label: "Solar detector", what: "Rooftop solar a customer has, found from meter data alone." },
      { ref: "model/ml_ev_detector", label: "EV detector", what: "EV charging at a customer, found from meter data alone." },
      { ref: "experiment", label: "MLflow experiment", what: "Every training run: parameters, test metrics, and the model logged." },
    ],
  },
  {
    title: "Data",
    assets: [
      { ref: "schema", label: "Main schema", what: "Every table below, in Catalog Explorer: lineage, history, permissions and sample data. The Lakebase synced tables (serving_*_v1) are here too, beside the serving_*_v1_src views they copy." },
      { ref: "table/app_feedback", label: "Feedback table", what: "What people send with Feedback: one row per submission, visible only to the app, its deployer and the feedback reviewers group." },
      { ref: "volume/feedback/app_feedback", label: "Feedback screenshots", what: "The screenshot attached to each submission." },
      { ref: "volume/main/basemap", label: "Basemap tiles", what: "The map's basemap tiles, which the app serves itself." },
    ],
  },
  {
    title: "Serving",
    assets: [
      { ref: "app", label: "This app", what: "Deployments, logs, permissions and resources." },
      { ref: "genie", label: "Genie space", what: "Ask the Map's space. Open it to ask questions directly, review the questions people asked, or run the benchmarks." },
      { ref: "warehouse", label: "SQL warehouse", what: "Runs Ask the Map's queries and the app's warehouse queries. Query history shows what the app ran." },
      { ref: "lakebase", label: "Lakebase project", what: "The Postgres database behind search, drawers, the map's territory and saved app state." },
    ],
  },
];

interface SchemaTable { name: string; type: string; comment: string | null }

export function WorkspaceGuide({ ws, wsError }: { ws: WorkspaceResources | null; wsError: string | null }) {
  const [tables, setTables] = useState<SchemaTable[] | null>(null);
  const [tablesError, setTablesError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/data-model/tables")
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        return (body.tables ?? []) as SchemaTable[];
      })
      .then((d) => { if (live) setTables(d); })
      .catch((e: unknown) => { if (live) setTablesError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, []);

  const byTier = useMemo(() => {
    const groups = new Map<string, SchemaTable[]>();
    for (const t of tables ?? []) {
      const k = tierOf(t.name);
      const list = groups.get(k);
      if (list) list.push(t);
      else groups.set(k, [t]);
    }
    return groups;
  }, [tables]);

  return (
    <div className="doc-guide">
      <h2>Where everything lives</h2>
      {wsError && <p className="doc-guide-error">Couldn't load this deployment's details, so assets aren't linked: {wsError}</p>}
      {!ws && !wsError && <p className="doc-guide-muted">Loading…</p>}
      {ws && (
        <p>
          This app reads <code>{ws.catalog}.{ws.schema}</code>
          {ws.baked ? <> and was built from bundle target <code>{ws.baked.target}</code></> : null}.
          Links open in the workspace.
        </p>
      )}
      {ws && !ws.baked && (
        <p className="doc-guide-note">
          Jobs, pipelines, the MLflow experiment and the Lakebase project aren't linked: this build didn't read
          the bundle. Build with <code>BUNDLE_TARGET</code> and <code>BUNDLE_PROFILE</code> set to add them.
        </p>
      )}

      {ws && SECTIONS.map((sec) => (
        <section key={sec.title} className="doc-guide-section">
          <h3>{sec.title}</h3>
          <ul className="doc-guide-list">
            {sec.assets.map((a) => <AssetRow key={a.ref} ws={ws} asset={a} />)}
          </ul>
        </section>
      ))}

      <section className="doc-guide-section">
        <h3>Tables{tables ? ` (${tables.length})` : ""}</h3>
        {tablesError && <p className="doc-guide-error">Couldn't list the tables: {tablesError}</p>}
        {!tables && !tablesError && <p className="doc-guide-muted">Loading…</p>}
        {tables && [...TIERS, OTHER_TIER].map((tier) => {
          const rows = byTier.get(tier.prefix) ?? [];
          if (rows.length === 0) return null;
          return (
            <details key={tier.prefix} className="doc-guide-tier">
              <summary>
                <span className="doc-guide-tier-name">{tier.label}</span>
                <span className="doc-guide-tier-count">{rows.length}</span>
                <span className="doc-guide-tier-blurb">{tier.blurb}</span>
              </summary>
              <ul className="doc-guide-tables">
                {rows.map((t) => {
                  const url = ws ? resolveWs(ws, `table/${t.name}`) : null;
                  return (
                    <li key={t.name}>
                      {url
                        ? <a href={url} target="_blank" rel="noreferrer"><code>{t.name}</code></a>
                        : <code>{t.name}</code>}
                      {t.type === "METRIC_VIEW" && <span className="doc-guide-badge">metric view</span>}
                      <span className="doc-guide-what">{firstSentence(t.comment)}</span>
                    </li>
                  );
                })}
              </ul>
            </details>
          );
        })}
      </section>
    </div>
  );
}

function AssetRow({ ws, asset }: { ws: WorkspaceResources; asset: Asset }) {
  const url = resolveWs(ws, asset.ref);
  const [kind, key] = asset.ref.split("/");
  const name = kind === "job" ? ws.baked?.jobs[key]?.name
    : kind === "pipeline" ? ws.baked?.pipelines[key]?.name
    : kind === "lakebase" ? ws.baked?.lakebase?.name
    : undefined;
  return (
    <li className={url ? "" : "doc-guide-missing"}>
      <div className="doc-guide-row-head">
        {url
          ? <a href={url} target="_blank" rel="noreferrer">{asset.label} <ExternalLink size={12} aria-hidden="true" /></a>
          : <span title="Not available in this deployment">{asset.label}</span>}
        {name && <code className="doc-guide-name">{name}</code>}
      </div>
      <div className="doc-guide-what">{asset.what}</div>
    </li>
  );
}
