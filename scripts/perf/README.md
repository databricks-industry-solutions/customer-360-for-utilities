# Perf and parity tools

Standard-library Python (two TypeScript scripts, noted below) plus the Databricks CLI (each script calls
`databricks api` with the `-p <profile>` you pass, so it uses your CLI auth).
Query parameters are always sent as Statement Execution named parameters,
never pasted into SQL.

| Script | What it does |
|---|---|
| `find_fixtures.py` | Picks ~20 fixture entities per dataset (vacant premise, multi-site chain, commercial parent, landlord, sub-metered, mover, bills at a prior premise, active outage, PV/EV detected, …) and writes them to `app/tests/fixtures/test_entities.json`. Selection rules: `find_fixtures.sql`. |
| `parity.py` | Runs two versions of each app query (`--old-ref` vs the working tree) for every fixture key and diffs the results field by field. Exits 1 on any difference. |
| `latency.py warehouse` | Server time per query × fixture from query history (compile / execution / total, bytes read). Each run is wrapped in an always-true nondeterministic filter (`rand() >= 0`) so the result cache can't answer it — the cache ignores comments and folds constant parameters away. |
| `complaint_parity.py` | Against a running app: for each grain, the complaint-volume layer's count per hex (`/api/genie/cells`) must equal the rail's "Complaints 90d" after clicking that hex (`/api/focus/set` + `/api/genie/group`), plus the unmapped count at premise grain. Exits 1 on any mismatch. |
| `latency.py route` | Times the app's analytics route on a running app (one route for both auth modes; it reports the mode from `/api/config/client`). AppKit caches results for an hour, so only a freshly restarted app gives cold-path numbers. |
| `territory_scale.ts` | Offline scale check for the map territory. Builds the `/api/map/territory` payload with the endpoint's encoder from a UC schema, reading the `serving_map_*_v1` view bodies through the warehouse (read only), and checks size ≤ 6 MB compressed, encode ≤ 10 s, ≤ 100 MB, lat/lon error < 2 m, an exact round trip and the browser aggregation's p95 ≤ 16 ms at z8/z10/z12 (including the full dot bundle and its paint at z12; the whole territory as dots, z8/z10, within the 50 ms repaint budget). Prints the largest columns. Caches source rows in `/tmp/territory-scale/` (`--refetch` to reread). TypeScript: `NODE_OPTIONS=--expose-gc app/node_modules/.bin/tsx scripts/perf/territory_scale.ts --profile <p> --warehouse <id> --schema <catalog.schema> [--out <json>]`. |
| `app/scripts/map-parity.ts` | Against a running app: the browser map's aggregation (`client/src/map/aggregate.ts`, over `/api/map/territory`) vs the warehouse map routes (`/api/genie/cells`, `/program-cells`, `/active-outage-cells`, `/points`), field by field, across the matrix (z8/z10/z12 × 3 centres × both grains, each filter, theme and program, dots). Cohorts: every definer the map sends (box over cells and over dots at z10 and z13, hex, attributes, a SQL cohort read back as rows) at each grain, checking that `/focus/summary` and `/genie/group` counts equal the territory mask's (`client/src/map/cohort.ts`) and the cohort's cells match; `--cohorts-only` runs just those. Allows only rounding-boundary risk, tied dominant themes and 1e-5° centroids. Exits 1 on any other difference. Dots compare every field the map draws or shows. `--quick` for one viewport, `--seed-difference` to prove it can fail. `app/node_modules/.bin/tsx app/scripts/map-parity.ts --url <app> --profile <p> --schema <catalog.schema> [--out <json>]`. |
| `app/tests/e2e/territory.spec.ts` | Against a running app: the browser map's budgets. After the territory loads, no `/api/genie/*` map requests; a 304 on revisit; repaint p95 ≤ 50 ms and main-thread heap ≤ 200 MB with `E2E_MAP_PERF=1 --headed` (real drags, wheel zooms and filter changes, timed by the app's `?map_perf=1` probe); a dot click through `/api/map/rows` and `/api/map/find`; a box over territory dots shows the cohort before `/api/focus/set` answers (held back 3 s; ≤ 50 ms after the mouse-up with `E2E_MAP_PERF=1`), and `/focus/summary` equals the mask's counts. `E2E_MAP_PERF=1 E2E_MAP_PERF_OUT=<json> npm run test:e2e -- --base-url <app> --dataset <d> --profile <p> tests/e2e/territory.spec.ts --headed`. |
| `map_latency.py` | Against a running app: times the Explorer map's warehouse-direct routes (`/api/genie/cells`, `/points`, `/program-cells`, `/active-outage-*`) for the viewports a 1400×900 map shows at each zoom, plus the territory-bounds analytics query. Every pan gets fresh random bounds (seed recorded) so the warehouse result cache can't answer. Asks for gzip like a browser (`kb` decoded, `wire_kb` sent). With `--warehouse-id` it splits each request into queue / compile / execute from query history, and the time before the first statement and after the last. With `--browser <fixtures-dataset>` it then runs `app/tests/e2e/map-latency.spec.ts` (below) against the same app and keeps its report under `browser`. |
| `app/tests/e2e/map-latency.spec.ts` | Against a running app, in the browser: the map before and after the browser territory. The same real gestures as `territory.spec.ts` (`mapGestures.ts`: pans, zooms into dots and back out, a filter toggled), run once on the territory and once with `?map_territory=off` (the warehouse routes). Each step is timed from the camera settling (or the debounced filter change) to the frame showing the new data; it waits until no map request is in flight and nothing has painted for 1 s. Also reports the first paint with data and, on the territory, when it was ready. Opt in, as it is slow: `E2E_MAP_LATENCY=1 E2E_MAP_LATENCY_OUT=<json> npm run test:e2e -- --base-url <app> --dataset <d> --profile <p> tests/e2e/map-latency.spec.ts --headed`, or via `map_latency.py --browser`. |
| `genie_eval.py` | Runs a Genie space's own benchmarks (`app/setup/01_create_genie_space.py`) `--runs` times through the benchmark evaluation API and keeps every question's assessment per run plus a per-question tally (Genie is not deterministic, so one run can't separate a change from noise). Questions whose benchmark SQL fails to evaluate are counted apart from wrong answers, and exit 1. `scripts/perf/genie_eval.py --space <id> -p <profile> --runs 3 --out <json>`. |
| `../check_comments.py` | Lints the UC comments of every table, view and metric view in a schema against the style guide: missing or over-200-character table comments, no "One row per …" grain, comments that restate the name, type, keys or join path, column comments that only repeat the name, and coded columns (flags, bands, statuses, …) with no comment. Read only; exits 1 on any finding. `scripts/check_comments.py -p <profile> --warehouse-id <id> --catalog <c> --schema <s> [--json <out>]`. |

The Playwright smoke suite (`npm run test:e2e`, in `app/`) opens a drawer for
every fixture key. Pass `--latency-out <file>` to record browser drawer times.

```bash
# 1. Fixtures for your dataset (once per data refresh)
python3 scripts/perf/find_fixtures.py --dataset mydata -p <profile> \
  --catalog <catalog> --schema <schema> --warehouse-id <id>

# 2. Did a query edit change any result?
python3 scripts/perf/parity.py --dataset mydata -p <profile> --warehouse-id <id>

# 3. Warehouse latency for the drawers' warehouse queries (or --queries a,b)
python3 scripts/perf/latency.py warehouse --dataset mydata -p <profile> \
  --warehouse-id <id> --out /tmp/latency.json

# 4. Drawer smoke against a deployed app
(cd app && npm run test:e2e -- --base-url https://<app-url> --dataset mydata --profile <profile>)
```
