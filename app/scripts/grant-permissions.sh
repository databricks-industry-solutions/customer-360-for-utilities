#!/usr/bin/env bash
set -euo pipefail

# Grant the App's service principal USE CATALOG + USE SCHEMA + SELECT on
# every UC schema the App reads. Databricks Apps run as a dedicated SP that
# does NOT inherit the deploying user's grants, so without this step every
# query returns
# [INSUFFICIENT_PERMISSIONS] User does not have USE SCHEMA on Schema 'X'.
#
# Run AFTER `databricks bundle deploy` + `bundle run <app>` has created the
# SP, and AFTER the curated bundle has created the schema.
#
# Note: in SP mode the "Ask the map" (Genie) route and every read run as the
# app's SERVICE PRINCIPAL (it mints an SP `all-apis` token; see geniePlugin.ts
# resolveToken). So the SP must be able to read the curated tables AND read/write
# the focus_set cohort table it populates — hence the app schema + app_focus_set
# grants below.
#
# AUTH_MODE selects WHO is granted (keep both paths, do not delete
# the SP path):
#   sp  (default) → grant the app's service principal (today's behavior).
#   obo           → grant $GRANTEE (the signed-in viewer principal), since under
#                   OBO every read runs as the viewer, not the SP.
# Note: in obo mode only $GRANTEE needs data grants (the app reads as the viewer).
# If you also want the app's own SP to read in obo mode as a fallback, the SP must
# ALSO be on the warehouse ACL.
#
# Usage:
#   bash scripts/grant-permissions.sh                                  # sp mode
#   AUTH_MODE=obo GRANTEE='<group cleared for customer data>' bash scripts/grant-permissions.sh
#   APP_NAME=other-app SCHEMAS="curated_x" bash scripts/grant-permissions.sh

# Load local, gitignored dev values (catalog/schema/warehouse) when present, so a
# maintainer's own environment overrides the neutral defaults below automatically.
_sd="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$_sd/dev-env.sh" ] && . "$_sd/dev-env.sh"

APP_NAME="${APP_NAME:-customer-360-for-utilities}"
CATALOG="${CATALOG:-main}"
# Single schema holding all raw_/curated_/ml_/app_ tables.
SCHEMA="${SCHEMA:-customer_360}"
# Your workspace's SQL warehouse id — required (statements run against it).
WAREHOUSE_ID="${WAREHOUSE_ID:-}"
PROFILE="${DATABRICKS_PROFILE:-DEFAULT}"
AUTH_MODE="${AUTH_MODE:-sp}"
GRANTEE="${GRANTEE:-}"

echo "App:       $APP_NAME"
echo "Catalog:   $CATALOG"
echo "Schema:    $SCHEMA"
echo "Warehouse: $WAREHOUSE_ID"
echo "Profile:   $PROFILE"
echo "Auth mode: $AUTH_MODE"
echo

if [ "$AUTH_MODE" = "obo" ]; then
  # No default grantee: SELECT on the schema reaches everyone in it.
  if [ -z "$GRANTEE" ]; then
    echo "error: AUTH_MODE=obo needs GRANTEE=<group or user> (the viewers cleared to see customer data)." >&2
    exit 1
  fi
  # OBO: grant the signed-in viewer principal. `GRANT … TO \`$GRANTEE\`` is
  # type-agnostic in SQL, so a group ('account users') or a user email both work
  # without a group_name/user_name distinction (unlike the Genie ACL API — see
  # 01_create_genie_space.py, which needs the user-vs-group heuristic).
  grantee_principal="$GRANTEE"
  echo "Grantee (viewer): $grantee_principal"
elif [ "$AUTH_MODE" = "sp" ]; then
  # SP: look up the App's service principal client id from the apps API.
  grantee_principal="$(
    databricks apps get "$APP_NAME" --profile "$PROFILE" --output json \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["service_principal_client_id"])'
  )"
  echo "Grantee (service principal): $grantee_principal"
else
  echo "ERROR: AUTH_MODE must be 'sp' or 'obo' (got '$AUTH_MODE')." >&2
  exit 1
fi
echo

_req_json="$(mktemp -t c360_grant.XXXXXX)"
trap 'rm -f "$_req_json"' EXIT

# Run one statement; print the raw API response. Values travel through the
# environment, never into Python source text, so a quote in an operator-supplied
# value can't break (or inject into) the request.
_statement() {
  STMT="$1" WH="$WAREHOUSE_ID" python3 -c 'import json,os; print(json.dumps({"warehouse_id": os.environ["WH"], "statement": os.environ["STMT"], "wait_timeout": "30s"}))' > "$_req_json"
  databricks api post /api/2.0/sql/statements --json @"$_req_json" --profile "$PROFILE" 2>&1
}

FAILED=0
run_grant() {
  local stmt="$1" state
  state="$(_statement "$stmt" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("status",{}).get("state","?"))
except Exception: print("ERROR")')"
  [ "$state" = "SUCCEEDED" ] || FAILED=1
  echo "  $state  $stmt"
}

run_grant "GRANT USE CATALOG ON CATALOG $CATALOG TO \`$grantee_principal\`"
run_grant "GRANT USE SCHEMA  ON SCHEMA  $CATALOG.$SCHEMA TO \`$grantee_principal\`"
if [ "$AUTH_MODE" = "obo" ]; then
  # One schema holds the viewer-readable data AND app_feedback, so the viewer
  # gets SELECT per object, never on the whole schema; app_* tables are excluded (app_focus_set is granted below, and
  # app_feedback is also row-filtered by 04_feedback_setup.py). Re-run after a
  # refresh that adds tables.
  run_grant "REVOKE SELECT ON SCHEMA $CATALOG.$SCHEMA FROM \`$grantee_principal\`"
  objects="$(_statement "SELECT table_name FROM $CATALOG.information_schema.tables WHERE table_schema = '$SCHEMA'" \
    | python3 -c 'import json,re,sys
d=json.load(sys.stdin)
for (n,) in (d.get("result") or {}).get("data_array") or []:
    if re.fullmatch(r"[A-Za-z0-9_]+", n) and not n.startswith(("app_", "__")): print(n)')"
  [ -n "$objects" ] || { echo "error: no tables found in $CATALOG.$SCHEMA to grant" >&2; exit 1; }
  for t in $objects; do
    run_grant "GRANT SELECT ON TABLE $CATALOG.$SCHEMA.$t TO \`$grantee_principal\`"
  done
  run_grant "GRANT SELECT ON TABLE $CATALOG.$SCHEMA.app_focus_set TO \`$grantee_principal\`"
else
  run_grant "GRANT SELECT      ON SCHEMA  $CATALOG.$SCHEMA TO \`$grantee_principal\`"
fi

# app_focus_set is read + written per session by whoever runs the query (the app
# SP in sp mode, the viewer in obo mode). MODIFY (not just SELECT) is required so
# the app can INSERT/REPLACE/DELETE the session's rows. In obo mode this widens
# MODIFY to the viewer principal ($GRANTEE).
# flags; REPLACE WHERE session_id still isolates each session's rows.
run_grant "GRANT MODIFY ON TABLE $CATALOG.$SCHEMA.app_focus_set TO \`$grantee_principal\`"

# Submit Feedback always runs as the app's SERVICE
# PRINCIPAL, in both auth modes. It shares the demo schema, so it is kept from
# viewers by the per-object grants above (obo) and a row filter (04_feedback_setup.py).
# Ordinary viewers get nothing here. Reviewers other than the deployer need
# SELECT on the table + READ VOLUME (set FEEDBACK_REVIEWERS_GROUP to grant
# them below) and must be in the target's feedback_reviewers_group (the row
# filter): re-run app_feedback_setup after changing it.
# Run app_feedback_setup first (it creates the volume and table).
if [ "$AUTH_MODE" = "sp" ]; then
  app_sp="$grantee_principal"
else
  app_sp="$(
    databricks apps get "$APP_NAME" --profile "$PROFILE" --output json \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["service_principal_client_id"])'
  )"
fi
FEEDBACK_SCHEMA="${FEEDBACK_SCHEMA:-${SCHEMA}}"
echo
echo "Feedback ($CATALOG.$FEEDBACK_SCHEMA) → app service principal $app_sp"
[ "$AUTH_MODE" = "sp" ] || run_grant "GRANT USE CATALOG ON CATALOG $CATALOG TO \`$app_sp\`"
run_grant "GRANT USE SCHEMA ON SCHEMA $CATALOG.$FEEDBACK_SCHEMA TO \`$app_sp\`"
run_grant "GRANT SELECT, MODIFY ON TABLE $CATALOG.$FEEDBACK_SCHEMA.app_feedback TO \`$app_sp\`"
run_grant "GRANT READ VOLUME, WRITE VOLUME ON VOLUME $CATALOG.$FEEDBACK_SCHEMA.app_feedback TO \`$app_sp\`"
# Feedback reviewers: the target's feedback_reviewers_group (the row filter)
# also needs to read the table and the screenshots.
if [ -n "${FEEDBACK_REVIEWERS_GROUP:-}" ]; then
  run_grant "GRANT USE CATALOG ON CATALOG $CATALOG TO \`$FEEDBACK_REVIEWERS_GROUP\`"
  run_grant "GRANT USE SCHEMA ON SCHEMA $CATALOG.$FEEDBACK_SCHEMA TO \`$FEEDBACK_REVIEWERS_GROUP\`"
  run_grant "GRANT SELECT ON TABLE $CATALOG.$FEEDBACK_SCHEMA.app_feedback TO \`$FEEDBACK_REVIEWERS_GROUP\`"
  run_grant "GRANT READ VOLUME ON VOLUME $CATALOG.$FEEDBACK_SCHEMA.app_feedback TO \`$FEEDBACK_REVIEWERS_GROUP\`"
fi

echo
if [ "$FAILED" != 0 ]; then
  echo "Some grants did NOT succeed (see the states above)." >&2
  exit 1
fi
echo "Done. Reload the App in your browser."
