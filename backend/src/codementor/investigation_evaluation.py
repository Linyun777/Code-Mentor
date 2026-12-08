"""Paired investigation runs and anonymous scoring packets."""
import argparse
import asyncio
import hashlib
import json
import random
import re
import time
from collections import Counter
from pathlib import Path
from uuid import uuid4

from .comparison import Comparisons
from .investigation import Investigations
from .investigation_policy import FINAL_TEMPLATE, Preview, Start
from .investigation_provider import local_provider
from .knowledge import Knowledge
from .semantic import _now, quota_remaining
from .semantic_context import SemanticContext
from .semantic_policy import MODEL
from .store import Store, key

EVALUATION_DAILY_LIMIT = 10


def blind_report(store, detail):
    report = detail["report"]
    if report is None:
        return {"report": None, "references": []}
    with store.connect() as db:
        ledger = {r["alias"]: json.loads(r["ref"]) for r in db.execute(
            "SELECT alias,ref FROM investigation_evidence WHERE run_id=? AND delivered_turn IS NOT NULL",
            (detail["runId"],))}
    aliases, evidence = {}, []

    def reference(ref):
        old = ref["evidenceKey"]
        if old not in aliases:
            aliases[old] = f"E{len(aliases) + 1}"
            pin = ledger[old]
            evidence.append({"evidenceKey": aliases[old], **{k: pin[k] for k in
                             ("side", "snapshotId", "evidenceId", "path", "range", "excerptRange", "anchorKind", "anchorId")}})
        return {k: v for k, v in dict(ref, evidenceKey=aliases[old]).items() if k != "ledger"}

    packet = {}
    for section in ("facts", "interpretations", "candidates"):
        field = "bindings" if section == "candidates" else "references"
        packet[section] = [{**item, field: [reference(r) for r in item[field]]} for item in report[section]]

    def rename(text):
        return re.sub(r"(?<![A-Za-z0-9_])E[1-6](?![A-Za-z0-9_])",
                      lambda match: aliases.get(match[0], match[0]), text)

    for section in packet.values():
        for item in section:
            item["text"] = rename(item["text"])
    packet["unknowns"] = [rename(text) for text in report["unknowns"]]
    return dict(report=packet, references=evidence)


def event_metrics(store, run):
    with store.connect() as db:
        rows = db.execute(
            "SELECT event,data FROM investigation_events WHERE run_id=? ORDER BY seq", (run,)
        ).fetchall()
    diagnostics, corrections = set(), set()
    for row in rows:
        event = json.loads(row["data"])
        if code := event.get("diagnosticCode"):
            diagnostics.add((event["step"], code))
        if row["event"] == "model_sent" and event.get("correctionUsed") is True:
            corrections.add(event["step"])
    counts = Counter(code for _, code in diagnostics)
    return dict(
        diagnosticCounts=dict(sorted(counts.items())),
        truncatedCount=counts["output_truncated"],
        correctionDispatches=len(corrections),
    )


async def evaluate(engine, cases, *, seed=None, live=False):
    """Cases contain repoId and the exact existing preview request under 'request'."""
    rng = random.Random(seed)
    requests = [(case["repoId"], Preview.model_validate(case["request"])) for case in cases]
    required = sum(1 + request.maxTurns for _, request in requests)
    if engine.daily_limit is not None and required > engine.daily_limit:
        raise ValueError("The complete evaluation exceeds the daily request limit")
    if live:
        budgets = sorted((request.mode, request.maxTurns) for _, request in requests)
        if budgets != [("explain_changes", 5), ("explore", 3)] or not engine.store.directory.name.endswith("_test"):
            raise ValueError("Live evaluation requires one three-turn Explore and one five-turn Changes case in a fresh _test data directory")
    now = _now()
    with engine.store.connect() as db:
        db.execute("BEGIN")
        quota_remaining(db, now, required, limit=engine.daily_limit)
        if live:
            if db.execute("SELECT 1 FROM investigation_runs UNION ALL SELECT 1 FROM semantic_runs LIMIT 1").fetchone():
                raise ValueError("Use a fresh evaluation database")
    pairs = []
    for repo, request in requests:
        tickets = [engine.preview(repo, request) for _ in range(2)]
        if tickets[0]["scopeDigest"] != tickets[1]["scopeDigest"]:
            raise ValueError("The evaluation scope changed")
        if any(ticket["provider"] != ("deepseek" if live else "local") for ticket in tickets):
            raise ValueError("The selected provider is unavailable for the complete scope")
        pairs.append((repo, tickets))
    blind, trace = [], []
    for case_no, (repo, tickets) in enumerate(pairs, 1):
        arms = []
        for variant, ticket in zip(("A", "B"), tickets):
            start = Start(previewId=ticket["previewId"], scopeDigest=ticket["scopeDigest"],
                          requestId=uuid4().hex, consent=True)
            before = time.monotonic()
            run, _, _ = engine.start(repo, start, baseline=variant == "A", quota_day=now.date())
            await engine.tasks[run]
            duration = round((time.monotonic() - before) * 1000)
            detail = engine.detail(repo, run)
            metrics = {k: ticket[k] for k in (
                "provider", "model", "scopeDigest", "templateHash", "schemaHash", "wireSchemaHash", "policyHash",
            )}
            metrics.update({k: ticket["limits"][k] for k in (
                "maxTurns", "maxTools", "tokenStop", "maxOutputTokens", "exploreMaxOutputTokens", "finalMaxOutputTokens",
            )})
            metrics.update(event_metrics(engine.store, run))
            metrics.update(variant=variant, runId=run, status=detail["status"], reason=detail["reason"],
                           diagnosticCode=detail["diagnosticCode"],
                           usage=detail["usage"], durationMs=duration, cost=None if live else 0,
                           requestModel=ticket["model"] if live else MODEL, reasoningEffort="none",
                           finalTemplateHash=hashlib.sha256(FINAL_TEMPLATE.encode()).hexdigest(),
                           datasetHash=key(repo, sorted(ticket["fingerprints"].items())))
            arms.append((blind_report(engine.store, detail), metrics))
        rng.shuffle(arms)
        blind.append(dict(case=case_no, reports=[packet for packet, _ in arms]))
        trace.append(dict(case=case_no, reports=[metrics for _, metrics in arms]))
    return blind, trace


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--seed", type=int)
    parser.add_argument("--live-allowlist", type=Path, help="Enable the authorized public synthetic holdout run")
    args = parser.parse_args()
    cases = json.loads(args.cases.read_text(encoding="utf-8"))
    args.output_dir.mkdir(parents=True, exist_ok=False)
    store = Store(args.data_dir)
    comparisons = Comparisons(store)
    context = SemanticContext(store, Knowledge(store, comparisons), comparisons)
    engine = Investigations(context, enabled=bool(args.live_allowlist), allowlist=args.live_allowlist,
                            transport=None if args.live_allowlist else local_provider,
                            daily_limit=EVALUATION_DAILY_LIMIT)
    blind, trace = asyncio.run(evaluate(engine, cases, seed=args.seed, live=bool(args.live_allowlist)))
    for name, result in (("blind", blind), ("unblind", trace)):
        (args.output_dir / f"{name}.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
