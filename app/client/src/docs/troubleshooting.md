## When something's wrong

### No data, or "You don't have access to the data behind this view"

The app shows only that message; the app's logs have the details
(`INSUFFICIENT_PERMISSIONS … USE SCHEMA`). The app's service principal
can't read [the schema](ws:schema). Run
`app/scripts/grant-permissions.sh` with the target's `CATALOG`, `SCHEMA` and
`WAREHOUSE_ID`. The grants take effect at once; no redeploy is needed. A
new app, or one that has been renamed, has a new service principal and
needs the grants again.

### "Catalog 'main' is not accessible"

The app was built without this target's catalog and schema, so it fell
back to the defaults in `app/app.yaml`. Export `DATABRICKS_CATALOG`,
`DATABRICKS_SCHEMA`, `DATABRICKS_GENIE_SPACE_ID` and `DATABRICKS_AUTH_MODE`
for the target, run `npm run build` again, and check `app/deploy/app.yaml`
before deploying.

### Ask the Map says you don't have access

The app's logs show a 403 from Genie: the service principal lacks CAN RUN on [the Genie space](ws:genie). Run
[the Genie space job](ws:job/app_genie_space), which grants it. A grant
made to an earlier app name doesn't carry over to a renamed app.

### Ask the Map's answers ignore the models or miss tables

The space is older than the repo's definition. Rerun
[the Genie space job](ws:job/app_genie_space). Open **How Genie got this** on
an answer to see which tables it used.

### "Genie is still working on this"

The app stops waiting after 100 seconds. Genie may still finish: ask again
in a minute, or ask a narrower question.

### The first view is slow

Two things scale to zero when idle and take a moment to wake:
- [the SQL warehouse](ws:warehouse): the app says so while it starts;
- [Lakebase](ws:lakebase): drawers and search can take a few seconds on the
  first request.

### Drawers show old data after a refresh

[The Lakebase refresh](ws:job/lakebase_refresh) swaps tables one at a time.
Until it finishes, a drawer can mix the new build with the old one. The map
switches when the refresh does, and open pages notice within 5 minutes.
`/api/health` on the app reports which build Lakebase holds.

### A job or pipeline failed

Open the run from [the master job](ws:job/customer_360_job). Pipeline
failures link to the pipeline's event log; every pipeline also writes an
`event_log_*` table in the schema you can query. If
`curated_contract_assertions` fails, the curated data broke a rule the app
depends on, such as a key that should be unique or a premise with no
location. Its output lists every check with how many rows break it.

### The Data Model is missing relationships

A foreign key can be dropped when a fact table refreshes before the
dimension it points to. Run [the curated pipeline](ws:pipeline/curated)
again.

### Something else

Use **Feedback** in the top bar. It saves your note, a screenshot and
the app version to [`app_feedback`](ws:table/app_feedback).
