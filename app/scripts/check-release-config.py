#!/usr/bin/env python3
"""Validate-time release-config consistency check.

Asserts a deploy target's auth configuration cannot be internally inconsistent.
Reads the *rendered* bundle (`databricks bundle validate -t <target> -o json`),
so it sees the real resolved values the deploy would use — including the
`app_user_api_scopes` *list*, which cannot be threaded into the
contract_assertions notebook (DAB will not serialize a complex variable into a
string base_parameter). The notebook covers the scalar-only invariants (#2, #4)
as an always-run pipeline gate; this script is the complete gate — run it before
deploying a release.

Invariants:
  #1  app_auth_mode == "obo"  iff  app_user_api_scopes is non-empty
  #2  obo mode                =>  viewer_grantee is non-empty
  #3  sp mode                 =>  app_user_api_scopes is empty
  #4  target "internal"       =>  app_auth_mode == "obo"
  #5  apply_data_asset_tags == "true"  iff  data_asset_tags is non-empty
      (and iff lakebase_custom_tags is non-empty)
  #6  every target other than "internal"  =>  app_auth_mode == "sp"
  #7  the rendered app permissions are only CAN_VIEW/CAN_USE grants to the
      app_access_permissions groups (plus the deployer's own CAN_MANAGE), and none
      is `users` / `account users` unless app_access_allow_all_users == "true" —
      which must be "false" on "external"
  #8  llm_endpoint is a Unity Gateway model service (catalog.schema.service,
      e.g. system.ai.<model>), never a databricks-* pay-per-token endpoint

It also cross-checks that the app resource's rendered `user_api_scopes` equals
the `app_user_api_scopes` variable value (guards a future mis-wire of the field).

app_access_permissions has no default (fail closed), so rendering a committed
target needs the deployer's .databricks/bundle/<target>/variable-overrides.json;
without it the target is reported as "#7 not set", not a crash.

Usage:
  python3 app/scripts/check-release-config.py                 # external internal dev prod
  python3 app/scripts/check-release-config.py <local-target>  # local-only targets too
  DATABRICKS_PROFILE=myprofile python3 app/scripts/check-release-config.py internal
"""
import json
import os
import subprocess
import sys

DEFAULT_TARGETS = ["external", "internal", "dev", "prod"]

ALL_USERS_GROUPS = {"users", "account users"}
APP_ACCESS_LEVELS = {"CAN_VIEW", "CAN_USE"}


class RenderError(Exception):
    pass


def render(target: str, profile: str) -> dict:
    """Return the rendered bundle JSON for a target, or raise RenderError."""
    proc = subprocess.run(
        ["databricks", "bundle", "validate", "-t", target, "--profile", profile, "-o", "json"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RenderError(proc.stderr.strip())
    return json.loads(proc.stdout)


def var(d: dict, name: str):
    return d.get("variables", {}).get(name, {}).get("value")


def check_target(target: str, profile: str) -> list:
    """Return a list of failure strings (empty = all invariants hold)."""
    try:
        d = render(target, profile)
    except RenderError as e:
        if "no value assigned to required variable app_access_permissions" in str(e):
            return [
                "#7 not set — supply app_access_permissions in "
                f".databricks/bundle/{target}/variable-overrides.json (see RELEASING.md)"
            ]
        return [f"bundle validate -t {target} failed:\n{e}"]
    mode = (var(d, "app_auth_mode") or "").strip().lower()
    scopes = var(d, "app_user_api_scopes") or []
    grantee = (var(d, "viewer_grantee") or "").strip()
    apply_tags = (var(d, "apply_data_asset_tags") or "").strip().lower()
    data_tags = var(d, "data_asset_tags") or {}
    rendered_app_scopes = (
        d.get("resources", {}).get("apps", {}).get("customer_360", {}).get("user_api_scopes")
    )

    non_empty = len(scopes) > 0
    fails = []

    # #1 — mode and scopes must agree.
    if (mode == "obo") != non_empty:
        fails.append(
            f"#1 mode/scopes disagree: app_auth_mode={mode!r} but "
            f"app_user_api_scopes={scopes!r} (obo iff non-empty)"
        )
    # #2 — obo requires a grantee.
    if mode == "obo" and not grantee:
        fails.append(f"#2 obo mode with empty viewer_grantee")
    # #3 — sp forbids scopes.
    if mode == "sp" and non_empty:
        fails.append(f"#3 sp mode with non-empty scopes {scopes!r}")
    # #4 — internal is obo by policy.
    if target == "internal" and mode != "obo":
        fails.append(f"#4 target 'internal' must be obo (got {mode!r})")
    # #5 — the scalar tag flag (threaded into the tagging notebooks) must agree
    #      with the declarative data_asset_tags map (used by the resource tags:
    #      fields). They are two encodings of one intent; drift would tag data
    #      assets the governed workspace rejects, or skip tags where they belong.
    if (apply_tags == "true") != (len(data_tags) > 0):
        fails.append(
            f"#5 apply_data_asset_tags={apply_tags!r} disagrees with "
            f"data_asset_tags={data_tags!r} (true iff non-empty)"
        )
    # #5 (Lakebase) — the project's custom_tags list is a third encoding of the
    # same intent (the postgres project takes [{key, value}], not a map).
    lb_tags = var(d, "lakebase_custom_tags") or []
    if (apply_tags == "true") != (len(lb_tags) > 0):
        fails.append(
            f"#5 apply_data_asset_tags={apply_tags!r} disagrees with "
            f"lakebase_custom_tags={lb_tags!r} (true iff non-empty)"
        )
    # #6 — outside internal, the app reads everything as its SP.
    if target != "internal" and mode != "sp":
        fails.append(f"#6 target {target!r} must be sp (got {mode!r}); only 'internal' is obo")
    # #7 — app access = PII clearance.
    fails.extend(check_app_access(target, d))
    # #8 — every LLM call goes through Unity Gateway: a system.ai (or other
    # UC model service) name, never a databricks-* pay-per-token endpoint.
    llm = (var(d, "llm_endpoint") or "").strip()
    if not llm or llm.startswith("databricks-") or llm.count(".") != 2:
        fails.append(f"#8 llm_endpoint must be a Unity Gateway model service <catalog>.<schema>.<service> (got {llm!r})")
    # cross-check the field is actually wired to the variable.
    if rendered_app_scopes is not None and list(rendered_app_scopes) != list(scopes):
        fails.append(
            f"app.user_api_scopes ({rendered_app_scopes!r}) != var app_user_api_scopes ({scopes!r})"
        )

    return fails


def check_app_access(target: str, d: dict) -> list:
    fails = []
    allow_all = (var(d, "app_access_allow_all_users") or "").strip().lower()
    def norm(name) -> str:
        return (name or "").strip().lower()

    raw = var(d, "app_access_permissions") or []
    if not isinstance(raw, list):
        return [f"#7 app_access_permissions must be a list of {{level, group_name}} (got {raw!r})"]
    entries = [e for e in raw if isinstance(e, dict)]
    fails.extend(
        f"#7 app_access_permissions entry must be {{level, group_name}} (got {e!r})"
        for e in raw if not isinstance(e, dict)
    )
    groups = {norm(e.get("group_name")) for e in entries if norm(e.get("group_name"))}
    for e in entries:
        if not norm(e.get("group_name")):
            fails.append(f"#7 app_access_permissions must list groups only (got {e!r})")
    if not groups:
        fails.append("#7 app_access_permissions lists no groups")
    if target == "external" and allow_all != "false":
        fails.append(f"#7 'external' must keep app_access_allow_all_users='false' (got {allow_all!r})")
    if groups & ALL_USERS_GROUPS and allow_all != "true":
        fails.append(
            f"#7 app_access_permissions grants {sorted(groups & ALL_USERS_GROUPS)} "
            "without app_access_allow_all_users='true'"
        )
    app_perms = (
        d.get("resources", {}).get("apps", {}).get("customer_360", {}).get("permissions") or []
    )
    deployer = (d.get("workspace", {}).get("current_user", {}) or {}).get("userName")
    for e in app_perms:
        level = e.get("level")
        principal = e.get("group_name") or e.get("user_name") or e.get("service_principal_name")
        if level == "CAN_MANAGE" and deployer and principal == deployer and not e.get("group_name"):
            continue  # DAB adds the deploying identity's own CAN_MANAGE (user or SP)
        if level not in APP_ACCESS_LEVELS or norm(e.get("group_name")) not in groups:
            fails.append(f"#7 unexpected app grant {level} → {principal!r}")
    return fails


def main() -> int:
    targets = sys.argv[1:] or DEFAULT_TARGETS
    profile = os.environ.get("DATABRICKS_PROFILE", "DEFAULT")
    any_fail = False
    for target in targets:
        fails = check_target(target, profile)
        if fails:
            any_fail = True
            print(f"FAIL  {target}")
            for f in fails:
                print(f"        {f}")
        else:
            print(f"PASS  {target}")
    if any_fail:
        print("\nRelease-config check FAILED.")
        return 1
    print("\nAll release-config invariants hold.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
