# Customer 360 for Utilities

[![Databricks](https://img.shields.io/badge/Databricks-Solution_Accelerator-FF3621?style=for-the-badge&logo=databricks)](https://databricks.com)
[![Unity Catalog](https://img.shields.io/badge/Unity_Catalog-Enabled-00A1C9?style=for-the-badge)](https://docs.databricks.com/en/data-governance/unity-catalog/index.html)
[![Serverless](https://img.shields.io/badge/Serverless-Compute-00C851?style=for-the-badge)](https://docs.databricks.com/en/compute/serverless.html)

Utilities accumulate an enormous amount of customer data — smart-meter intervals,
account and rate history, building characteristics, weather, and the unstructured
record of every complaint and service call — but it's usually scattered across a
dozen systems, each refreshed at a different time, and impossible to query
together. **Customer 360 for Utilities** brings all of it into one governed,
curated data model: **fresh** rather than a quarterly extract, **scalable** to
what AMI data actually produces (hourly interval reads across a full customer
base, not a thin sample), and spanning both **structured** signal (usage, rates,
transactions) and **unstructured** signal (complaint text, service interactions)
side by side. On top of that model sit a **Genie space** for natural-language
ad hoc analysis and an **interactive app** — an exploration map, relationship
history, complaint drivers, and ML predictions — built directly on the curated
tables.

That foundation is what unlocks the use cases utilities actually pay for: rate
design grounded in real interval data, EE/DER program targeting based on who can
actually benefit, end-use technology detection (EV, solar, HVAC) without a truck
roll, complaint root-cause analytics that closes the loop between what customers
say and what their meter shows, and cohort/segmentation views an analyst or CSR
can use instead of stitching together five screens. All of it in service of the
metric utilities are ultimately measured on: **customer satisfaction**.

```mermaid
flowchart TB
    subgraph IN["📥 Data Inputs"]
        direction TB
        AMI["📊 AMI / smart-meter interval usage<br/><small>hourly, scales to a full customer base</small>"]
        CIS["🧾 Account / premise / meter / rate history<br/><small>structured, CIS-style transactional records</small>"]
        CX["💬 Customer complaints & service interactions<br/><small>unstructured text</small>"]
        BLD["🏠 Building footprints & characteristics<br/><small>FEMA / ORNL USA Structures</small>"]
        WX["☀️ Weather & solar generation<br/><small>NREL EULP AMY2018 (keyless)</small>"]
        LOAD["📈 Reference load shapes<br/><small>NREL ResStock / ComStock</small>"]
        GEO["🗺️ Geography & boundaries<br/><small>US Census TIGER/Line</small>"]
    end

    subgraph DBX["Databricks"]
        direction LR
        ING["Ingest"] --> SYN["Synthesize"] --> CUR["Curated star schema"] --> ML["ML"]
    end

    subgraph OUT["📤 Use Cases"]
        direction TB
        RATE["Rate design & tariff analysis"]
        DER["EE / DER program design & targeting"]
        TECH["End-use technology detection<br/><small>EV, solar, HVAC</small>"]
        COMP["Complaint drivers & root-cause analytics"]
        SEG["Customer segmentation & cohort analysis"]
        REL["360° relationship view for CSR / ops"]
    end

    IN --> DBX --> OUT
```

Every use case above feeds a single outcome utilities care about most: **CSAT
improvement** — fewer surprised customers, faster complaint resolution, and
programs targeted at the households and businesses that actually need them.

## Intent: what this repo is (and isn't)

This is a **demo and accelerator repo**, not a production data platform. Two
things are worth understanding before you dig into the pipeline:

- **The ETL deliberately balances grounded and synthetic data.** Buildings,
  their locations, and county boundaries are real (FEMA/ORNL footprints, Census
  TIGER geography) — but no utility will hand over real customer usage data for
  a public demo, so hourly consumption, complaints, and account history are
  synthetically generated to be *statistically realistic* against those real
  buildings (e.g., load shapes conditioned on real building characteristics and
  weather). Getting that balance right — real enough to be credible, synthetic
  enough to be shareable — is most of what the pipeline in `src/` actually does.
- **The real value is the accelerator, not the demo data.** The data model, the
  visuals, the ML models, and the app behavior are all meant to be replaced or
  extended by the utility that adopts this: swap in a real AMI feed, add real
  rate structures, retrain the ML on real meters, reskin the app. See
  [Make it yours](#make-it-yours) below for the concrete steps to do exactly
  that. This repo is a vetted starting point, not a finished product —
  it will keep evolving; see the [Roadmap](#roadmap).

## Quickstart

**Who can open the app = who can see customer data.** Outside the `internal`
target, the app reads everything as its service principal. Grant app access
(`app_access_permissions`) only to people cleared to see customer PII. It has no
default, so a deploy fails until you set it — and because it's a list, it can't
be passed with `--var`. Put it in `.databricks/bundle/<target>/variable-overrides.json`
(gitignored), e.g. for the default `dev` target:

```json
{
  "app_access_permissions": [
    { "level": "CAN_VIEW", "group_name": "<your-pii-cleared-group>" }
  ]
}
```

`CAN_VIEW` on the app is `CAN_USE` (open the app); the same list gets `CAN_VIEW`
on the bundle's jobs and pipelines. A workspace-wide group (`users` /
`account users`) is rejected by `app/scripts/check-release-config.py` unless the
target also sets `app_access_allow_all_users: "true"` (meant only for demo
workspaces; never on `external`).

```bash
# 1. Point at your environment. The catalog must already exist; the schema is
#    created for you. These two vars are the only things you must set.
databricks bundle deploy \
  --var catalog=my_catalog \
  --var schema=customer_360 \
  --var warehouse_id=<sql_warehouse_id>

# 2. Run the end-to-end data + ML pipeline (one Job orchestrates everything).
databricks bundle run customer_360_job

# 3. (Apps) build the app, deploy, create its focus-set table, cut the
#    basemap, grant the SP, then start it.
(cd app && npm install && npm run build)
databricks bundle deploy --var catalog=my_catalog --var schema=customer_360
databricks bundle run app_focus_set_setup
databricks bundle run basemap_refresh           # map tiles; then monthly on its own
bash app/scripts/grant-permissions.sh          # CATALOG=.. SCHEMA=.. WAREHOUSE_ID=..
databricks bundle run customer_360              # start the app
# 4. Once, on a new target: re-sync Lakebase so the now-started app's service
#    principal gets its read grants (step 2 ran before it had a Postgres role).
databricks bundle run lakebase_refresh
```

**Documentation lives in the app.** Its Documentation page links to every
workspace asset this deployment uses and has the how-to pages: refresh,
retrain, change the Genie space, use your own data, access, troubleshooting.
For the jobs, pipelines, MLflow experiment and Lakebase project to be linked,
build after a deploy with the target and profile you deploy with:
`BUNDLE_TARGET=<target> BUNDLE_PROFILE=<profile> npm run build`.

**Unity Gateway is required.** Every LLM call (the synthetic complaint,
social and survey text, and survey themes) uses `ai_query` on a Unity Gateway
model service, `system.ai.meta-llama-3-1-8b-instruct` by default
(`llm_endpoint`). Set `llm_text: "off"` to build without LLM calls.

**Lakebase is required.** Drawers and search read from Lakebase Postgres
(Autoscaling, AWS or Azure), which the bundle creates per target (project
`lakebase_project_id`). The workspace must have Lakebase Autoscaling enabled;
endpoints scale to zero when idle.

The Lakebase refresh (`lakebase_refresh`) runs as the bundle deployer, who
owns the Lakebase project, the synced tables and their sync pipeline. For a
long-lived deployment, consider moving it to a service principal so it
doesn't depend on one person. That takes `run_as` on `lakebase_refresh` and
`pipe_serving`, `CAN_MANAGE` on the project, and a Postgres role for the
service principal (bundle `postgres_roles`) in `DATABRICKS_SUPERUSER`. It
needs that role to build indexes on the synced tables and grant the app read
access. Set this up before the first refresh, so the service principal
creates the sync pipeline. Changing an existing pipeline's owner needs a
metastore admin; otherwise, recreate the synced tables as the service
principal.

**One schema.** Everything lands in the target's schema, including the
Lakebase synced tables (`serving_*_v1`, copied from the `serving_*_v1_src`
views) and Submit Feedback (`app_feedback`, whose row filter shows rows only to
the app's service principal, the deployer and the optional
`feedback_reviewers_group`).

**Upgrading a v1.2.0 deployment.** v1.2.0 used two more schemas,
`<schema>_serving` and `<schema>_feedback`. Before deploying this version,
detach them from the bundle from your v1.2.0 checkout, so the deploy leaves
them and their data alone:

```bash
databricks bundle deployment unbind serving_schema -t <target>
databricks bundle deployment unbind feedback_schema -t <target>
```

Then build and deploy as above, and run `lakebase_refresh`. It builds the
`_src` views, drops the v1.2.0 views whose names the synced tables now take,
and syncs the tables into the main schema. Run `app_feedback_setup` and
`grant-permissions.sh`, and restart the app. Once the app works, copy any
feedback you want to keep and delete the two old schemas.

## Architecture (at a glance)

The diagram above shows the *what* (inputs → Databricks → use cases). A few things
are worth calling out about *how* it's built:

- **A single orchestration job.** One Job (`customer_360_job`) runs the
  entire DAG end to end — ingest, synthesize, curate, and train/score ML — so the
  whole solution stands up (or refreshes) from a single command.
- **A curated star schema at the center.** The heart of the solution is a
  well-modeled star schema (`dim_*` / `fact_*` / `bridge_*`, with `metric_*`
  views on top) that everything else — the app, the Genie space, the ML models —
  reads from. It's a shared, governed source of truth, not a pile of ad hoc
  tables.
- **UC-managed Delta tables with real metadata.** Every table is a Unity
  Catalog–managed Delta table, so you get solid query performance out of the box
  plus genuine metadata — foreign-key constraints, column comments, and lineage —
  that makes the model self-describing to analysts, to Genie, and to the app's
  ERD alike.
- **Modular by design.** Each tier (ingest / synthesize / curate / ML features)
  is an independent module publishing to the one schema, so a real utility can
  swap any piece — a data source, the schema shape, a model — without unpicking
  the rest.
- **MLflow-managed models.** The ML models (EV / PV detection, complaint
  prediction) are trained, tracked, and versioned with MLflow against the Unity
  Catalog model registry, so runs, metrics, and the registered models that back
  the app's predictions are all reproducible and governed.
- **An AppKit app on top.** The app reads the curated tables directly; catalog +
  schema are injected at runtime, so the same build deploys to any environment.

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the full design (and the planned
boundary-spine follow-up).

## Make it yours

This repo is designed to be taken apart and rebuilt around a real utility's data,
not run as-is. That's a real path with a real order of operations — here's what
it actually looks like:

1. **Bring your own data.** Replace the synthetic `raw_*` sources — AMI interval
   reads, account/premise/meter/rate history, complaints, building
   characteristics — with real feeds of the same shape. Each curated source is
   reached through a `*_schema` config key rather than a hardcoded table
   reference (see `ARCHITECTURE.md` §6), so this is a swap, not a rewrite: point
   the key at your table and drop the generator that used to fake that source.
   You likely won't have every source the demo has (ResStock/ComStock load
   shapes are already optional here) — that's fine, the demo is built to run
   with fewer inputs than it ships with.
2. **Refine the curated layer.** This is where the real modeling work happens.
   The demo's star schema (`dim_*` / `fact_*` / `bridge_*`) is a reasonable
   starting shape, but your rate structures, service classes, account
   hierarchies, and history semantics won't match it exactly — expect to add,
   split, or reshape tables here. This is also where you'll infer anything your
   raw data doesn't hand you directly (derived segments, imputed attributes,
   reconciled identities across source systems) — push that logic into the
   curated transformations rather than the app.
3. **Update the app to the new model.** The app's queries
   (`app/config/queries/*.sql`) and map layer are written against the demo's
   curated schema, not a generic interface — once step 2 changes that schema's
   shape, these need to change with it. Budget real time here; this isn't a
   config toggle.
4. **Apply your brand.** `app/client/src/config.ts` is the single source for
   the customer-facing utility name, and the theme lives in CSS custom
   properties in `app/client/src/App.css` (`--accent` and friends) —
   deliberately brand-neutral in the demo so they're a straight swap for your
   logo and color scheme.
5. **Build ML models for your actual priorities.** `40_ml/ev_detector/` (EV
   detection from AMI patterns) is a reference pattern to copy, not the model
   every utility needs — see `ARCHITECTURE.md` §8 for the four-file structure
   and drop in a `40_ml/<model>/` for whatever you're actually trying to solve
   (churn, DER siting, outage risk, load forecasting, ...).
6. **Tune scale and geography** as you go — `customer_sample_size`,
   `states_filter` / `state_fips` / `target_geoids` / `target_state` —
   these are the cheap knobs, not the hard work.

## Public data sources & their licenses

The real, grounded inputs to the data model (see [Intent](#intent-what-this-repo-is-and-isnt))
come from a handful of public datasets. Everything else — customer usage,
account history, complaints — is synthesized on top of them and is not derived
from any licensed third-party data. Each real source, its provenance, and its
license:

| Dataset | Used for | Provenance | License |
| --- | --- | --- | --- |
| **FEMA / ORNL USA Structures** | Building footprints, occupancy class, centroids | `s3://fema-femadata/Partners/ORNL/USA_Structures/` (public S3) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| **NREL End-Use Load Profiles (EULP) — AMY2018 weather** | Hourly dry-bulb temperature, solar irradiance, humidity, wind per county | OEDI public S3 (`oedi-data-lake`); [data.openei.org/submissions/4520](https://data.openei.org/submissions/4520) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| **NREL End-Use Load Profiles — ResStock / ComStock** | Reference residential/commercial load shapes + PV generation shape (optional) | OEDI public S3 (`oedi-data-lake/nrel-pds-building-stock/end-use-load-profiles-for-us-building-stock`) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| **US Census TIGER/Line** | County boundary geometry (NAD83 / EPSG:4269) | [www2.census.gov/geo/tiger/](https://www2.census.gov/geo/tiger/) | Public domain (U.S. Government work) |

**Attribution.** The NREL End-Use Load Profiles data (weather, ResStock, and
ComStock) is cited as: Wilson, Eric, et al. *End-Use Load Profiles for the U.S.
Building Stock.* National Renewable Energy Laboratory (NREL), 14 October 2021,
Open Energy Data Initiative (OEDI). DOI:
[10.25984/1876417](https://doi.org/10.25984/1876417). CC BY 4.0 and CC BY 4.0
data reuse requires retaining these attributions in any redistribution.

Open-source library dependencies bundled or used by this repo (the app and the
Python pipeline) are attributed by license in [`NOTICE`](./NOTICE); this
repo's own license is [`LICENSE`](./LICENSE).

## Roadmap

- The boundary-spine redesign is planned — see the Roadmap in
  [`ARCHITECTURE.md`](./ARCHITECTURE.md).
