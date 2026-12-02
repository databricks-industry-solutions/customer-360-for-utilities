#!/usr/bin/env python3
"""Run a Genie space's benchmarks several times and keep the per-question results.

Genie is not deterministic, so one run can't tell a real change from noise:
this starts --runs benchmark evaluation runs (the space's own benchmarks, from
app/setup/01_create_genie_space.py), waits for each, and writes every question's
assessment per run plus a per-question tally. Used for the comments rewrite
Use it to compare runs before and after a change: same space, same questions.

  scripts/perf/genie_eval.py --space <space_id> -p <profile> --runs 3 \\
      --out <out.json>

Questions that fail to evaluate (the benchmark SQL itself errors) are counted
separately from wrong answers.
"""
import argparse
import json
import subprocess
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone


TRANSIENT = ("no such host", "connection reset", "i/o timeout", "TLS handshake timeout")


def cli(profile, *args, tries=4):
    for attempt in range(tries):
        out = subprocess.run(["databricks", "genie", *args, "-p", profile, "-o", "json"], capture_output=True, text=True)
        if out.returncode == 0:
            return json.loads(out.stdout or "{}")
        # A network blip (DNS, reset) shouldn't end a 15-minute eval. Never
        # retry the create: a lost response may have started a run.
        if args[0] == "genie-create-eval-run" or not any(t in out.stderr for t in TRANSIENT) or attempt == tries - 1:
            raise RuntimeError(f"databricks genie {' '.join(args)}: {out.stderr.strip()}")
        time.sleep(10 * (attempt + 1))


def run_once(space, profile, poll_s=15, timeout_s=1800):
    run = cli(profile, "genie-create-eval-run", space, "--json", "{}")
    rid = run["eval_run_id"]
    start = time.time()
    while True:
        st = cli(profile, "genie-get-eval-run", space, rid)
        status = st.get("eval_run_status")
        if status is None:
            raise RuntimeError(f"eval run {rid}: no status in {st}")
        if status == "DONE":
            break
        if status not in ("RUNNING", "PENDING", "QUEUED"):
            raise RuntimeError(f"eval run {rid} ended {status}")
        if time.time() - start > timeout_s:
            raise RuntimeError(f"eval run {rid} not done after {timeout_s} s")
        time.sleep(poll_s)
    results, token = [], None
    while True:
        page = cli(profile, "genie-list-eval-results", space, rid, *(["--page-token", token] if token else []))
        results += page.get("eval_results", [])
        token = page.get("next_page_token")
        if not token:
            break
    if len(results) != st.get("num_questions", len(results)):
        raise RuntimeError(f"eval run {rid}: {len(results)} results for {st.get('num_questions')} questions")
    rows = []
    for r in results:
        assessment = None
        if r.get("status") == "DONE":
            d = cli(profile, "genie-get-eval-result-details", space, rid, r["result_id"])
            assessment = d.get("assessment")
        rows.append({"question": r["question"], "status": r.get("status"), "assessment": assessment})
    return {"eval_run_id": rid, "status": st.get("eval_run_status"), "num_correct": st.get("num_correct"),
            "num_questions": st.get("num_questions"), "seconds": round(time.time() - start), "results": rows}


def outcome(row):
    if row["status"] != "DONE":
        return "eval_failed"
    return "good" if row["assessment"] == "GOOD" else "bad"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--space", required=True)
    ap.add_argument("-p", "--profile", required=True)
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--label", default="")
    ap.add_argument("--out")
    a = ap.parse_args()

    runs = []

    def report():
        tally = defaultdict(Counter)
        for r in runs:
            for row in r["results"]:
                tally[row["question"]][outcome(row)] += 1
        total = Counter()
        for c in tally.values():
            total.update(c)
        rep = {
            "space_id": a.space, "label": a.label, "measured": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "runs": len(runs), "good": total["good"], "bad": total["bad"], "eval_failed": total["eval_failed"],
            "answers": sum(total.values()),
            "by_question": {q: dict(c) for q, c in sorted(tally.items())},
            "run_details": runs,
        }
        if a.out:  # after every run, so a later failure keeps the earlier ones
            with open(a.out, "w") as f:
                json.dump(rep, f, indent=2)
                f.write("\n")
        return rep, total

    for i in range(a.runs):
        r = run_once(a.space, a.profile)
        print(f"run {i + 1}/{a.runs}: {r['num_correct']}/{r['num_questions']} correct ({r['seconds']} s)", file=sys.stderr)
        runs.append(r)
        report()

    rep, total = report()
    print(json.dumps({k: v for k, v in rep.items() if k != "run_details"}, indent=2))
    return 1 if total["eval_failed"] else 0


if __name__ == "__main__":
    sys.exit(main())
