"""Transactional run state and replayable events."""

import json
from secrets import choice

from .errors import MentorError
from .investigation_policy import POLICY_HASH, SCOPE_ALPHABET, SCOPE_TAG_LENGTH
from .semantic import _iso, _now
from .semantic_context import _claim_guard
from .store import dump, key


def allocate_scope_tag(db, disclosure):
    for _ in range(16):
        tag = "".join(choice(SCOPE_ALPHABET) for _ in range(SCOPE_TAG_LENGTH))
        digest = key(tag)
        if not disclosure.blocked(tag) and not db.execute(
            "SELECT 1 FROM investigation_runs WHERE json_extract(scope,'$.scopeTagDigest')=? LIMIT 1",
            (digest,),
        ).fetchone():
            return tag, digest
    raise MentorError("INVESTIGATION_SCOPE_UNAVAILABLE", "Could not reserve an investigation scope", 429)


def event(db, run, name, status="running", *, provider=None, now=None, **meta):
    if name != "terminal" and not db.execute(
        "SELECT 1 FROM investigation_runs WHERE id=? AND state='running'", (run,)
    ).fetchone():
        return
    seq = db.execute("SELECT coalesce(max(seq),0)+1 FROM investigation_events WHERE run_id=?", (run,)).fetchone()[
        0
    ]
    data = dict(runId=run, seq=seq, step=meta.pop("step", 0), status=status, **meta)
    if provider:
        data["provider"] = provider
    db.execute(
        "INSERT INTO investigation_events VALUES(?,?,?,?,?,?)",
        (run, seq, name, dump(data), _iso(now or _now()), provider),
    )


def finish(db, run, state, reason=None, report=None, *, diagnostic=None, step=None, phase=None):
    changed = db.execute(
        """UPDATE investigation_runs SET state=?,reason=?,report=?
        WHERE id=? AND state='running'""",
        (state, reason, dump(report) if report else None, run),
    )
    if changed.rowcount:
        if step is None:
            sent = db.execute(
                "SELECT data FROM investigation_events WHERE run_id=? AND event='model_sent' ORDER BY seq DESC LIMIT 1",
                (run,),
            ).fetchone()
            last = json.loads(sent["data"]) if sent else {}
            step, phase = last.get("step", 0), last.get("phase")
        meta = {"diagnosticCode": diagnostic} if diagnostic else {}
        if phase:
            meta["phase"] = phase
        event(db, run, "terminal", state, step=step, reason=reason, **meta)


def current(db, repo, scope):
    if scope["policyHash"] != POLICY_HASH:
        return False
    if scope["guard"] is not None:
        sub = scope["modeSubject"]
        if _claim_guard(db, repo, sub["claimId"], sub["unitId"]) != tuple(scope["guard"]):
            return False
    return all(
        db.execute(
            "SELECT 1 FROM snapshots WHERE id=? AND repo_id=? AND fingerprint=? AND state='published'",
            (snap, repo, fp),
        ).fetchone()
        for snap, fp in scope["fingerprints"].items()
    )
