## Give someone access

### Who can open the app

Opening the app means seeing customer data. In `sp` mode, the default
everywhere except the `internal` target, the app reads as its own service
principal, so **everyone who can open it sees everything it can read**. Give
access only to people cleared to see customer details.

App access comes from the `app_access_permissions` bundle variable. It's a
list, so it goes in `.databricks/bundle/<target>/variable-overrides.json`
(gitignored) rather than `--var`:

```json
{
  "app_access_permissions": [
    { "level": "CAN_VIEW", "group_name": "<your-cleared-group>" }
  ]
}
```

`CAN_VIEW` lets them open [the app](ws:app). The same people get view access
to the bundle's jobs and pipelines. `bundle deploy` applies it. A
workspace-wide group (`users`, `account users`) is refused unless the target
sets `app_access_allow_all_users: "true"`, which is meant for demo workspaces
only.

### What the app's service principal needs

The service principal inherits nothing from the person who deployed it:

- **Unity Catalog:** `USE CATALOG`, `USE SCHEMA` and `SELECT` on
  [the schema](ws:schema), plus `MODIFY` on `app_focus_set`. Grant these
  with `app/scripts/grant-permissions.sh`, after the app has been deployed
  once and its service principal exists.
- **The Genie space:** CAN RUN, granted by
  [the Genie space job](ws:job/app_genie_space).
- **Lakebase:** read on the serving tables, granted by each
  [Lakebase refresh](ws:job/lakebase_refresh). On a new target, run it once
  more after the app's first start, when its Postgres role exists.
- **The SQL warehouse and Lakebase project:** declared as app resources in
  `resources/app.yml`, so the deploy grants them.

### `obo` mode

In `obo` mode the app reads as the signed-in person instead. They need
`SELECT` on the schema's data objects, CAN USE on [the warehouse](ws:warehouse)
and CAN RUN on [the Genie space](ws:genie). Set `viewer_grantee` on the target
to their group, so the Genie space job grants CAN RUN to it. Grant the data with
`AUTH_MODE=obo GRANTEE='<group>' bash app/scripts/grant-permissions.sh`.

Everything lives in one schema, including Submit Feedback, so obo mode grants
`SELECT` per object (every table and view except the `app_*` ones), never on
the whole schema. Re-run the script after a refresh adds a table.
`app_feedback` also carries a row filter that only returns rows to the app's
service principal, the deployer and the target's `feedback_reviewers_group`.
