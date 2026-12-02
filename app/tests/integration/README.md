Integration tests hit real services or a real AppKit app:
- `plugins.integration.test.ts`: each custom plugin's route in a real AppKit app, with the workspace edge faked.
- `appState.integration.test.ts`: `app_state` against a real Lakebase (the dev project), in a scratch schema. Skipped unless `APP_STATE_IT_PGHOST` / `_PGUSER` / `_PGPASSWORD` are set; see its header.

Run with `npm run test:integration`. `npm test` runs both projects.
