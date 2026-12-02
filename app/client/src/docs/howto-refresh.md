## Refresh the data

### Everything

Run [the master job](ws:job/customer_360_job), from its page (**Run now**) or
the CLI:

```bash
databricks bundle run customer_360_job -t <target> -p <profile>
```

It runs ingest, synthetic generation, the curated pipeline, checks and
comments, the metric views, all three models, and finally the
[Lakebase refresh](ws:job/lakebase_refresh). Downloads already on disk are
skipped, so a rerun spends most of its time in the pipelines and model
training. If a task fails, open the run from the job page; pipeline tasks
link through to their pipeline's event log.

### Only part of it

Pass the tasks you need with `--only`. Downstream tasks don't run on their
own, so name them too:

```bash
# Curated logic changed: rebuild curated and everything that reads it
databricks bundle run customer_360_job -t <target> -p <profile> \
  --only cm_change_feeds,pipe_curated,curated_contract_assertions,curated_table_comments,curated_metric_views,lakebase_refresh
```

Keep `cm_change_feeds` with `pipe_curated`: the curated pipeline does a full
refresh and needs that task's change feeds.

### Only what the app reads

After a change to a `serving_*` view, or to get Lakebase back in step with
the curated tables, run just [the Lakebase refresh](ws:job/lakebase_refresh):

```bash
databricks bundle run lakebase_refresh -t <target> -p <profile>
```

It rebuilds the [serving pipeline](ws:pipeline/pipe_serving), checks it,
syncs it to [Lakebase](ws:lakebase), then marks the new build. For a few
minutes, drawers can mix the new build with the old one. The map keeps the
old build until the marker moves, then picks up the new one on its own; open
pages check every 5 minutes.

### Scale and place

The amount and location of data are bundle variables, set per target:
`customer_sample_size`, the territory (`state_fips`, `target_geoids`,
`seed_lat` / `seed_lon`), `history_months` and `as_of_date`. Change them in
the target, `bundle deploy`, then rerun the master job. For quick checks, a
few thousand customers is enough.
