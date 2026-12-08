"""Read-only projection from a sealed investigation into a current knowledge draft."""
import hashlib
import json
import re

from .errors import MentorError
from .investigation_policy import POLICY_HASH, Report
from .investigation_store import current
from .investigation_tools import disclosure_for, validate_report_text
from .knowledge import MAX_CLAIMS, UNIT_SELECT, _repository, _validate_bindings
from .knowledge_views import BindingInput
from .protocol import Range
from .query import missing
from .repository import SourceRanges, disclosed_path


def superseded(reason):
    return MentorError("SUPERSEDED", "The candidate must be investigated again", details={"reason": reason})


def resolve_bindings(context, db, row, candidate, disclosure):
    head = row["head"]
    inputs, pins = [], {}
    for binding in candidate.bindings:
        if binding.side != "new":
            raise ValueError("target_binding_missing")
        entry = db.execute("""
            SELECT * FROM investigation_evidence WHERE repo_id=? AND run_id=? AND alias=?
            AND snapshot_id=? AND side='new' AND policy_hash=? AND delivered_turn IS NOT NULL
        """, (row["repo_id"], row["id"], binding.evidenceKey, head, POLICY_HASH)).fetchone()
        if not entry:
            raise superseded("binding_changed")
        ref = json.loads(entry["ref"])
        if binding.role not in ref["roles"]:
            raise ValueError("invalid_binding")
        inputs.append(BindingInput(role=binding.role, evidenceId=entry["evidence_id"],
                                   anchorKind=ref["anchorKind"], anchorId=ref["anchorId"]))
        pins[binding.role, entry["evidence_id"]] = entry

    if not inputs:
        raise ValueError("target_binding_missing")
    try:
        verified = _validate_bindings(db, head, inputs)
    except MentorError as error:
        if error.status == 422:
            raise ValueError("invalid_binding") from None
        if error.status == 404:
            raise superseded("binding_changed") from None
        raise
    bindings, excerpts = [], []
    for item in verified:
        ref, role = item["evidence"], item["role"]
        pin = pins[role, ref["evidenceId"]]
        original = json.loads(pin["ref"])
        if (ref["availability"] != "available" or not disclosed_path(ref["path"])
                or any(original[k] != v for k, v in ref.items())):
            raise superseded("binding_changed")
        try:
            source = context.queries.evidence(head, ref["evidenceId"])["text"]
        except MentorError as error:
            if error.status in (403, 404, 409):
                raise superseded("binding_changed") from None
            raise
        span = Range.model_validate_json(pin["excerpt_range"])
        start, end = span.startOffset, span.endOffset
        if not (ref["range"]["startOffset"] <= start < end <= ref["range"]["endOffset"]
                and SourceRanges(source).valid(span)):
            raise superseded("binding_changed")
        blocked = db.execute("SELECT span FROM evidence WHERE snapshot_id=? AND path=? AND blocked_rule IS NOT NULL",
                             (head, ref["path"]))
        for restricted, in blocked:
            bounds = json.loads(restricted)
            if start < bounds["endOffset"] and bounds["startOffset"] < end:
                raise superseded("binding_changed")
        excerpt = source.encode("utf-16-le")[2 * start:2 * end].decode("utf-16-le")
        if hashlib.sha256(excerpt.encode()).hexdigest() != pin["excerpt_hash"] or disclosure.blocked(excerpt, source=True):
            raise superseded("binding_changed")
        excerpts.append(excerpt)
        bindings.append(dict(ref, role=role, evidenceKey=pin["alias"], excerptRange=span.model_dump(),
                             line=span.startLineNumber))
    return bindings, excerpts


def project(context, repo, run, ident, *, api_key):
    def unavailable(reason):
        return dict(candidateId=ident, adoptable=False, unadoptableReason=reason)

    with context.store.connect() as db:
        db.execute("BEGIN")
        row = db.execute("SELECT * FROM investigation_runs WHERE repo_id=? AND id=?", (repo, run)).fetchone()
        if not row:
            raise missing("Investigation")
        if not re.fullmatch(r"C[1-4]", ident):
            raise missing("Candidate")
        candidate = None
        try:
            report = Report.model_validate_json(row["report"]) if row["report"] else None
        except ValueError:
            report = None
        if report:
            candidate = next((c for c in report.candidates if c.id == ident), None)
            if candidate is None:
                raise missing("Candidate")
        scope = json.loads(row["scope"])
        if row["policy_hash"] != POLICY_HASH or scope["policyHash"] != POLICY_HASH:
            raise superseded("policy_changed")
        head = row["head"]
        if _repository(db, repo)["current_snapshot"] != head:
            raise superseded("target_snapshot_changed")
        if row["state"] == "superseded" or not current(db, repo, scope):
            raise superseded("subject_changed")
        if row["state"] == "running":
            return unavailable("run_incomplete")
        if row["state"] != "ready" or candidate is None:
            return unavailable("report_unavailable")
        sub = scope["modeSubject"]
        if scope["mode"] == "review_knowledge":
            recall = context.knowledge.recall(repo, head, unit=sub["unitId"], status="all")
            item = next((i for i in recall["items"] if i["claimId"] == sub["claimId"]), None)
            if (not item or item["displayDigest"] != sub["displayDigest"]
                    or item["baselineSnapshotId"] != row["base"] or item["currentVersionId"] != sub["claimVersionId"]):
                raise superseded("review_changed")
        if not candidate.adoptable:
            return unavailable(candidate.unadoptableReason)
        namespace = report.facts[0].references[0].ledger
        if any(binding.ledger != namespace for binding in candidate.bindings):
            return unavailable("invalid_binding")
        disclosure = disclosure_for(db, repo, row["base"], head, api_key=api_key)
        try:
            bindings, excerpts = resolve_bindings(context, db, row, candidate, disclosure)
        except ValueError as error:
            return unavailable("target_binding_missing" if str(error) == "target_binding_missing" else "invalid_binding")
        text = candidate.text.strip()
        try:
            validate_report_text(text, disclosure, excerpts)
        except ValueError:
            return unavailable("policy_blocked")
        if len(text) > 2000:
            return unavailable("invalid_text")
        draft = dict(candidateId=ident, adoptable=True, unadoptableReason=None, text=text,
                     snapshotId=head, bindings=bindings)
        if scope["mode"] == "review_knowledge":
            return dict(draft, suggestedAction="edit_claim", unitId=sub["unitId"], claimId=sub["claimId"],
                        expectedVersionId=sub["claimVersionId"])
        anchor = next((a for a in scope["anchors"] if a["side"] == "new"), bindings[0])
        table, column = ("symbols", "id") if anchor["anchorKind"] == "symbol" else ("sites", "source_id")
        symbol = db.execute(f"SELECT {column} FROM {table} WHERE snapshot_id=? AND id=?",
                            (head, anchor["anchorId"])).fetchone()
        if not symbol:
            raise superseded("subject_changed")
        units = db.execute(UNIT_SELECT + " AND u.anchor_snapshot_id=? AND u.anchor_symbol_id=? ORDER BY u.id",
                           (repo, head, symbol[0]))
        return dict(draft, suggestedAction="create_claim", suggestedAnchorSymbolId=symbol[0],
                    suggestedUnits=[dict(unitId=u["id"], title=u["title"], claimCount=u["claim_count"])
                                    for u in units if u["claim_count"] < MAX_CLAIMS])
