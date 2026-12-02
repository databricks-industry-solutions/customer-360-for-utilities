## Use your own data

The `raw_*` tables are where your data goes in. Everything after them (the
curated model, metric views, models, serving tables and this app) reads
only the curated tables, so it keeps working once the curated tables are
built from your sources instead of the generators.

### The order to do it in

1. **Start with the spine.** Customers, accounts, premises, service points,
   meters, the account-to-premise history, and geography. With these and
   `curated_demo_config`, the map, search and drawers work. The contract for
   each table, including its keys and how history is dated, is in the repo
   at `docs/curated-layer-contract.md`.
2. **Add facts one source at a time.** Each fact turns on its own part of the
   app: billing turns on the bill chart, outages the reliability views,
   surveys the Customer Satisfaction view. A fact you don't have leaves only
   its own panel empty.
3. **Regenerate the rest.** The `ml_*`, `serving_*` and `metric_*` tables
   are derived. Rerun them rather than mapping into them.
4. **Point the bundle and the app at your catalog and schema.** Set
   `catalog` and `schema` on your target. Build the app with
   `DATABRICKS_CATALOG` and `DATABRICKS_SCHEMA` exported; the build writes
   them into the app's `app.yaml`. The app's queries pick them up at startup,
   so no query needs editing.

### Where the synthetic data comes from

- `src/10_ingest/`: public downloads.
- `src/20_synthetic/transformations/`: one folder per source system the
  generators stand in for.

To replace a source, remove its generator and land your table under the same
name and shape, or change the curated SQL in `src/30_curated/` to read yours.

### What stays demo-only

- The utility name: `app/client/src/config.ts`.
- The colours: CSS variables in `app/client/src/App.css`.

Both are placeholders meant to be replaced. The app's queries
(`app/config/queries/`) are written against this curated model: if you
reshape it, they change with it.
