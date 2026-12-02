## How it fits together

One bundle deploys everything here into one catalog and schema. Data flows in
one direction:

1. **[The master job](ws:job/customer_360_job)** downloads public data
   (building footprints, census counties, weather, reference load shapes) and
   generates synthetic customers, accounts, meters, bills, outages, complaints
   and surveys from it. Those land as `raw_*` tables.
2. **[The curated pipeline](ws:pipeline/curated)** turns them into the star
   schema: `dim_*`, `fact_*` and `bridge_*` tables with real foreign keys. The
   same job then checks the result (contract assertions), writes the table and
   column comments, and creates the nine `metric_*` views.
3. **The ML tasks** train three models on features built by
   [the features pipeline](ws:pipeline/ml_features), register them in Unity
   Catalog, and write predictions back as `ml_*` tables.
4. **[The Lakebase refresh](ws:job/lakebase_refresh)** builds the `serving_*`
   tables and syncs them to [Lakebase Postgres](ws:lakebase).
5. **This app** reads both. Search, most of the customer and premise
   drawers, and the map's territory come from Lakebase; the map then
   aggregates in your browser. Some drawer charts, the Customer
   Satisfaction view and the reference pages query the
   [SQL warehouse](ws:warehouse). Ask the Map goes through
   [the Genie space](ws:genie).

Every step is listed, with links, under
[Where everything lives](doc:where-everything-lives).

### What the app stores

- **Your preferences, recent customers, pins and saved focus groups:** the
  `app_state` schema in Lakebase. The app creates and migrates it at startup.
- **The current focus cohort:** `app_focus_set` in the main schema, so Genie
  can read it when you ask about "these customers".
- **Submitted feedback:** [`app_feedback`](ws:table/app_feedback) and its
  screenshot volume in the main schema. A row filter shows its rows only to
  the app, the deployer and the target's `feedback_reviewers_group`.

### Dates

The data has a fixed "today", the `as_of_date` bundle variable, stored in
`curated_demo_config`. "Last 90 days" everywhere, including in Genie answers,
counts back from that date, so results don't drift between runs.

### Counting: customers, premises, owners

A customer can have several accounts, and an account can serve several
premises over time. The map counts by premise (a service location) or by
customer, and says which. A multi-site business is one customer with many
premises. Owners are tracked separately from the customers who live there.

### Look at the live model

- [Data Model](app:data-model): every table and foreign key, read from Unity
  Catalog.
- [Metrics Catalog](app:metrics-catalog): each metric view's measures and
  dimensions, with their definitions.
