import json
from collections import Counter, defaultdict
from datetime import UTC, datetime
from itertools import batched
from pathlib import Path
from typing import get_args
from uuid import uuid4

from .comparison import Comparisons
from .errors import MentorError
from .evolution import Pair
from .knowledge_recall import RULE_VERSION, RecallPair, evidence_ref
from .knowledge_views import RecallFilter
from .query import _placeholders, invalid, missing
from .repository import Repo, secret_rule
from .store import dump, key

MAX_CLAIMS = 12
FILTERS = get_args(RecallFilter)
SITE_ROLES = ("boundary", "test")
FILTER_STATUS = {"stale": "potentially_stale", "insufficient": "insufficient_evidence", "valid": "valid"}


def _now():
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _check_text(text):
    if secret_rule(text):
        raise MentorError("SENSITIVE_CONTENT", "Knowledge text contains restricted content", 422)


def _repository(db, repo):
    row = db.execute("SELECT current_snapshot, generation FROM repos WHERE id=?", (repo,)).fetchone()
    if row is None:
        raise missing("Repository")
    return row


def _published(db, repo, snapshot):
    row = db.execute("""
        SELECT id, commit_id FROM snapshots WHERE id=? AND repo_id=? AND state='published'
    """, (snapshot, repo)).fetchone()
    if row is None:
        raise missing("Snapshot")
    return row


def _unit_view(row):
    return {"unitId": row["id"], "repoId": row["repo_id"], "unitRevision": row["revision"], "kind": row["kind"],
            "title": row["title"], "anchorSnapshotId": row["anchor_snapshot_id"],
            "anchorSymbolId": row["anchor_symbol_id"], "createdAt": row["created_at"], "claimCount": row["claim_count"]}


UNIT_SELECT = """
    SELECT u.*, (SELECT count(*) FROM claims c WHERE c.unit_id=u.id) AS claim_count
    FROM knowledge_units u WHERE u.repo_id=?
"""


def _unit(db, repo, ident):
    row = db.execute(UNIT_SELECT + " AND u.id=?", (repo, ident)).fetchone()
    if row is None:
        raise missing("Knowledge unit")
    return row


def _version(row, bindings):
    return {"claimVersionId": row["version_id"], "versionNo": row["version_no"],
            "parentVersionId": row["parent_version_id"], "text": row["text"],
            "authoredSnapshotId": row["authored_snapshot_id"], "createdAt": row["created_at"], "bindings": bindings}


def _review(row, prefix=""):
    ident = row[prefix + "review_id"]
    if ident is None:
        return None
    return {"reviewId": ident, "claimVersionId": row[prefix + "version_id"],
            "reviewedSnapshotId": row[prefix + "snapshot_id"], "reviewedCommit": row[prefix + "commit_id"],
            "reviewedAt": row[prefix + "reviewed_at"]}


def _claim_view(row, bindings):
    return {"claimId": row["claim_id"], "claimRevision": row["revision"],
            "currentVersion": _version(row, bindings), "latestReview": _review(row, "latest_")}


# The current pointer stands independently of the version shown in a preview.
# For an explicit base, choose the newest version with actual bindings there,
# using its latest review at that base when it has one.
CLAIMS_SELECT = """
    SELECT c.id AS claim_id, c.unit_id, c.revision, c.current_version_id, v.id AS version_id,
           v.version_no, v.parent_version_id, v.authored_snapshot_id, v.text, v.created_at,
           latest.id AS latest_review_id, latest.claim_version_id AS latest_version_id,
           latest.reviewed_snapshot_id AS latest_snapshot_id, sl.commit_id AS latest_commit_id,
           latest.reviewed_at AS latest_reviewed_at,
           shown.id AS shown_review_id, shown.claim_version_id AS shown_version_id,
           shown.reviewed_snapshot_id AS shown_snapshot_id, ss.commit_id AS shown_commit_id,
           shown.reviewed_at AS shown_reviewed_at,
           CASE WHEN latest.claim_version_id=c.current_version_id THEN latest.reviewed_snapshot_id
                ELSE cur.authored_snapshot_id END AS effective_base,
           CASE WHEN :base IS NULL AND latest.claim_version_id=v.id THEN latest.id
                WHEN :base IS NOT NULL AND at_base.claim_version_id=v.id THEN at_base.id END AS source_review_id
    FROM claims c
    JOIN claim_versions cur ON cur.id=c.current_version_id
    LEFT JOIN reviews latest ON latest.id=c.latest_review_id
    LEFT JOIN snapshots sl ON sl.id=latest.reviewed_snapshot_id
    LEFT JOIN reviews at_base ON :base IS NOT NULL AND at_base.seq=(
        SELECT seq FROM reviews WHERE claim_id=c.id AND reviewed_snapshot_id=:base ORDER BY seq DESC LIMIT 1
    )
    LEFT JOIN claim_versions reviewed ON reviewed.id=at_base.claim_version_id
    LEFT JOIN claim_versions authored ON :base IS NOT NULL AND authored.id=(
        SELECT id FROM claim_versions WHERE claim_id=c.id AND authored_snapshot_id=:base
        ORDER BY version_no DESC LIMIT 1
    )
    LEFT JOIN claim_versions v ON v.id=CASE
        WHEN :base IS NULL THEN c.current_version_id
        WHEN authored.version_no > coalesce(reviewed.version_no, 0) THEN authored.id
        ELSE reviewed.id END
    LEFT JOIN reviews shown ON shown.seq=CASE WHEN latest.claim_version_id=v.id THEN latest.seq
        WHEN v.id IS NOT NULL AND :base IS NOT NULL THEN (
            SELECT seq FROM reviews WHERE claim_id=c.id AND claim_version_id=v.id ORDER BY seq DESC LIMIT 1
        ) END
    LEFT JOIN snapshots ss ON ss.id=shown.reviewed_snapshot_id
    WHERE c.repo_id=:repo
"""


def _claims(db, repo, *, unit=None, base=None, ids=None):
    params = {"repo": repo, "base": base}
    sql = CLAIMS_SELECT
    if unit is not None:
        sql += " AND c.unit_id=:unit"
        params["unit"] = unit
    if ids is None:
        return db.execute(sql + " ORDER BY c.unit_id, c.id", params).fetchall()
    rows = []
    for batch in batched(ids, 500):
        bound = {f"id_{index}": ident for index, ident in enumerate(batch)}
        placeholders = ",".join(":" + name for name in bound)
        rows.extend(db.execute(sql + f" AND c.id IN ({placeholders})", {**params, **bound}))
    return rows


def _bindings(db, ids, *, reviews=False):
    table, owner = ("review_evidence", "review_id") if reviews else ("claim_evidence", "claim_version_id")
    groups = defaultdict(list)
    for batch in batched(dict.fromkeys(ids), 500):
        for row in db.execute(f"""
            SELECT b.*, e.path, e.span, e.blocked_rule FROM {table} b
            JOIN evidence e ON e.snapshot_id=b.snapshot_id AND e.id=b.evidence_id
            WHERE b.{owner} IN ({_placeholders(batch)}) ORDER BY b.role, b.evidence_id
        """, batch):
            groups[row[owner]].append({"role": row["role"], "evidence": evidence_ref(
                row["snapshot_id"], row["evidence_id"], row["anchor_kind"], row["anchor_id"],
                row["path"], json.loads(row["span"]), row["blocked_rule"],
            )})
    return groups


def _validate_bindings(db, snapshot, supplied):
    keys = set()
    bindings = []
    for binding in supplied:
        role, kind = binding.role, binding.anchorKind
        if kind == "site" and role not in SITE_ROLES:
            raise invalid("This evidence role requires a symbol declaration")
        pair = role, binding.evidenceId
        if pair in keys:
            raise invalid("Each role and evidence pair may be bound once")
        keys.add(pair)
        table, reference = ("symbols", "declared_by") if kind == "symbol" else ("sites", "evidence_id")
        row = db.execute(f"""
            SELECT e.id, e.path, e.span, e.blocked_rule FROM {table} a
            JOIN evidence e ON e.snapshot_id=a.snapshot_id AND e.id=a.{reference}
            WHERE a.snapshot_id=? AND a.id=? AND e.id=?
        """, (snapshot, binding.anchorId, binding.evidenceId)).fetchone()
        if row is None:
            raise missing("Evidence for the anchor")
        bindings.append({"role": role, "evidence": evidence_ref(
            snapshot, row["id"], kind, binding.anchorId, row["path"], json.loads(row["span"]), row["blocked_rule"],
        )})
    return sorted(bindings, key=lambda binding: (binding["role"], binding["evidence"]["evidenceId"]))


def _binding_values(ident, role, evidence):
    return (ident, evidence["snapshotId"], role, evidence["anchorKind"], evidence["anchorId"], evidence["evidenceId"])


def _record_version(db, repo, claim, version, number, parent, body, bindings):
    db.executemany("INSERT INTO claim_evidence VALUES (?, ?, ?, ?, ?, ?)",
                   (_binding_values(version, binding["role"], binding["evidence"]) for binding in bindings))
    db.execute("""
        INSERT INTO claim_versions (id, claim_id, repo_id, version_no, parent_version_id,
                                    authored_snapshot_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    """, (version, claim, repo, number, parent, body.snapshotId, body.text, _now()))


def _selection_sources(db, rows):
    authored = _bindings(db, (row["version_id"] for row in rows if row["source_review_id"] is None))
    reviewed = _bindings(db, (row["source_review_id"] for row in rows if row["source_review_id"] is not None),
                         reviews=True)
    return {row["claim_id"]: (reviewed[row["source_review_id"]] if row["source_review_id"] else authored[row["version_id"]])
            for row in rows}


def _blocked_reason(current, row, baseline, status):
    if not current:
        return "not_current"
    if row["version_id"] != row["current_version_id"]:
        return "claim_changed"
    if baseline != row["effective_base"]:
        return "baseline_changed"
    if status == "insufficient_evidence":
        return status
    return None


def _conflict(reason, claims):
    return MentorError("REVIEW_CONFLICT", "The review preview changed. Fetch a new preview and select the items again",
                       details={"reason": reason, "conflictClaimIds": sorted(set(claims))})


def _replay(db, repo, request_id, request_digest):
    row = db.execute("""
        SELECT request_digest, response FROM review_batches WHERE repo_id=? AND request_id=?
    """, (repo, request_id)).fetchone()
    if row is None:
        return None
    if row["request_digest"] != request_digest:
        raise MentorError("REQUEST_ID_CONFLICT", "This review request ID already has different content")
    return json.loads(row["response"])


def _review_state(db, repo, body, selected):
    repository = _repository(db, repo)
    head = _published(db, repo, body.targetSnapshotId)
    if head["id"] != repository["current_snapshot"]:
        raise _conflict("not_current", selected)
    if body.repoGeneration != repository["generation"]:
        raise _conflict("generation_changed", selected)
    rows = _claims(db, repo, ids=selected)
    if len(rows) != len(selected):
        raise missing("Claim")
    changed = []
    for row in rows:
        ident = row["claim_id"]
        item = selected[ident]
        if row["version_id"] != item.claimVersionId:
            if not db.execute("SELECT 1 FROM claim_versions WHERE claim_id=? AND id=?",
                              (ident, item.claimVersionId)).fetchone():
                raise missing("Claim version")
            changed.append(ident)
        if row["latest_review_id"] != item.expectedReviewId:
            if item.expectedReviewId is not None and not db.execute(
                "SELECT 1 FROM reviews WHERE claim_id=? AND id=?", (ident, item.expectedReviewId),
            ).fetchone():
                raise missing("Review")
            changed.append(ident)
        if row["effective_base"] != item.baselineSnapshotId:
            _published(db, repo, item.baselineSnapshotId)
            changed.append(ident)
        if row["revision"] != item.claimRevision:
            changed.append(ident)
    if changed:
        raise _conflict("claim_changed", changed)
    return head, rows


def _verify_display(db, head, selected, previews):
    if any(item["evidenceStatus"] == "insufficient_evidence" for item in previews):
        raise MentorError("INSUFFICIENT_EVIDENCE", "Replace the insufficient evidence and preview the claim again", 422)
    changed = []
    for preview in previews:
        ident = preview["claimId"]
        item = selected[ident]
        target_ids = [binding["target"]["evidenceId"] for binding in preview["mappedBindings"]]
        if target_ids != item.targetEvidenceIds:
            for evidence in set(item.targetEvidenceIds).difference(target_ids):
                if not db.execute("SELECT 1 FROM evidence WHERE snapshot_id=? AND id=?", (head, evidence)).fetchone():
                    raise missing("Target evidence")
            changed.append(ident)
        if preview["displayDigest"] != item.displayDigest:
            changed.append(ident)
    if changed:
        raise _conflict("digest_mismatch", changed)


def _write_reviews(db, repo, body, previews, request_digest):
    batch, reviewed = uuid4().hex, _now()
    items = [{"claimId": item["claimId"], "claimVersionId": item["claimVersionId"], "reviewId": uuid4().hex,
              "baselineSnapshotId": body.targetSnapshotId} for item in previews]
    result = {"requestId": body.requestId, "batchId": batch, "targetSnapshotId": body.targetSnapshotId,
              "repoGeneration": body.repoGeneration, "items": items}
    db.execute("INSERT INTO review_batches VALUES (?, ?, ?, ?, ?)",
               (batch, repo, body.requestId, request_digest, dump(result)))
    for item, preview in zip(items, previews, strict=True):
        ident, version, review = item["claimId"], item["claimVersionId"], item["reviewId"]
        db.executemany("INSERT INTO review_evidence VALUES (?, ?, ?, ?, ?, ?)",
                       (_binding_values(review, binding["role"], binding["target"]) for binding in preview["mappedBindings"]))
        db.execute("""
            INSERT INTO reviews (id, claim_id, repo_id, claim_version_id, reviewed_snapshot_id,
                                 previous_review_id, repo_generation, reviewed_at, batch_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (review, ident, repo, version, body.targetSnapshotId, preview["expectedReviewId"],
              body.repoGeneration, reviewed, batch))
        advanced = db.execute("""
            UPDATE claims SET latest_review_id=? WHERE id=? AND repo_id=? AND current_version_id=?
              AND revision=? AND latest_review_id IS ?
        """, (review, ident, repo, version, preview["claimRevision"], preview["expectedReviewId"]))
        if advanced.rowcount != 1:
            raise _conflict("claim_changed", (ident,))
    return result


class Knowledge:
    def __init__(self, store, comparisons=None):
        self.store = store
        self.comparisons = comparisons if comparisons is not None else Comparisons(store)

    def list_units(self, repo, *, snapshot=None, anchor=None):
        with self.store.connect() as db:
            db.execute("BEGIN")
            _repository(db, repo)
            if snapshot is not None:
                _published(db, repo, snapshot)
                if anchor is not None and not db.execute(
                    "SELECT 1 FROM symbols WHERE snapshot_id=? AND id=?", (snapshot, anchor),
                ).fetchone():
                    raise missing("Anchor symbol")
            rows = db.execute(UNIT_SELECT + """
                AND (? IS NULL OR u.anchor_snapshot_id=?) AND (? IS NULL OR u.anchor_symbol_id=?)
                ORDER BY u.created_at, u.id
            """, (repo, snapshot, snapshot, anchor, anchor))
            return {"items": [_unit_view(row) for row in rows]}

    def create_unit(self, repo, body):
        _check_text(body.title)
        with self.store.connect(write=True) as db:
            _published(db, repo, body.snapshotId)
            anchor = db.execute("SELECT kind FROM symbols WHERE snapshot_id=? AND id=?",
                                (body.snapshotId, body.anchorSymbolId)).fetchone()
            if anchor is None:
                raise missing("Anchor symbol")
            if body.kind == "module" and anchor["kind"] != "module":
                raise invalid("A module unit requires a module symbol")
            ident = uuid4().hex
            db.execute("""
                INSERT INTO knowledge_units (id, repo_id, kind, title, anchor_snapshot_id, anchor_symbol_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (ident, repo, body.kind, body.title, body.snapshotId, body.anchorSymbolId, _now()))
            return _unit_view(_unit(db, repo, ident))

    def edit_unit(self, repo, ident, body):
        _check_text(body.title)
        with self.store.connect(write=True) as db:
            _unit(db, repo, ident)
            updated = db.execute("""
                UPDATE knowledge_units SET title=?, revision=revision+1 WHERE id=? AND repo_id=? AND revision=?
            """, (body.title, ident, repo, body.expectedUnitRevision))
            if updated.rowcount != 1:
                raise MentorError("UNIT_CONFLICT", "The unit was renamed. Fetch the current title and try again")
            return _unit_view(_unit(db, repo, ident))

    def show_unit(self, repo, ident):
        with self.store.connect() as db:
            db.execute("BEGIN")
            unit = _unit_view(_unit(db, repo, ident))
            rows = _claims(db, repo, unit=ident)
            groups = _bindings(db, (row["version_id"] for row in rows))
            return {**unit, "claims": [_claim_view(row, groups[row["version_id"]]) for row in rows]}

    def create_claim(self, repo, unit, body):
        _check_text(body.text)
        with self.store.connect(write=True) as db:
            owner = _unit(db, repo, unit)
            if owner["claim_count"] >= MAX_CLAIMS:
                raise invalid("A knowledge unit may have at most 12 claims")
            _published(db, repo, body.snapshotId)
            bindings = _validate_bindings(db, body.snapshotId, body.bindings)
            ident, version = uuid4().hex, uuid4().hex
            db.execute("INSERT INTO claims (id, unit_id, repo_id, current_version_id) VALUES (?, ?, ?, ?)",
                       (ident, unit, repo, version))
            _record_version(db, repo, ident, version, 1, None, body, bindings)
            return _claim_view(_claims(db, repo, ids=(ident,))[0], bindings)

    def edit_claim(self, repo, ident, body):
        _check_text(body.text)
        with self.store.connect(write=True) as db:
            rows = _claims(db, repo, ids=(ident,))
            if not rows:
                raise missing("Claim")
            row = rows[0]
            if row["current_version_id"] != body.expectedVersionId:
                raise MentorError("CLAIM_CONFLICT", "The claim was edited. Fetch the current version and try again")
            _published(db, repo, body.snapshotId)
            bindings = _validate_bindings(db, body.snapshotId, body.bindings)
            version = uuid4().hex
            _record_version(db, repo, ident, version, row["version_no"] + 1, body.expectedVersionId, body, bindings)
            result = db.execute("""
                UPDATE claims SET current_version_id=?, revision=revision+1
                WHERE id=? AND repo_id=? AND current_version_id=?
            """, (version, ident, repo, body.expectedVersionId))
            if result.rowcount != 1:
                raise MentorError("CLAIM_CONFLICT", "The claim was edited. Fetch the current version and try again")
            return _claim_view(_claims(db, repo, ids=(ident,))[0], bindings)

    def history(self, repo, ident):
        with self.store.connect() as db:
            db.execute("BEGIN")
            versions = db.execute("""
                SELECT id AS version_id, version_no, parent_version_id, text, authored_snapshot_id, created_at
                FROM claim_versions WHERE claim_id=? AND repo_id=? ORDER BY version_no DESC
            """, (ident, repo)).fetchall()
            if not versions:
                raise missing("Claim")
            reviews = db.execute("""
                SELECT r.id AS review_id, r.claim_version_id AS version_id, r.reviewed_snapshot_id AS snapshot_id,
                       s.commit_id, r.reviewed_at, r.previous_review_id, r.repo_generation, r.batch_id
                FROM reviews r JOIN snapshots s ON s.id=r.reviewed_snapshot_id
                WHERE r.claim_id=? AND r.repo_id=? ORDER BY r.seq DESC
            """, (ident, repo)).fetchall()
            original = _bindings(db, (row["version_id"] for row in versions))
            reviewed = _bindings(db, (row["review_id"] for row in reviews), reviews=True)
        records = defaultdict(list)
        for row in reviews:
            records[row["version_id"]].append({
                **_review(row), "previousReviewId": row["previous_review_id"], "repoGeneration": row["repo_generation"],
                "batchId": row["batch_id"], "bindings": reviewed[row["review_id"]],
            })
        return {"claimId": ident, "items": [
            {**_version(row, original[row["version_id"]]), "reviews": records[row["version_id"]]} for row in versions
        ]}

    def _previews(self, repo, head, generation, current, rows, bindings, *, base=None):
        groups = defaultdict(list)
        for row in rows:
            groups[base if base is not None else row["effective_base"]].append(row)
        items = []
        for baseline, group in sorted(groups.items()):
            pair = Pair(repo, baseline, head)
            items.extend(self._preview_pair(pair, generation, current, group, bindings))
        return sorted(items, key=lambda item: (item["unitId"], item["claimId"]))

    def _preview_pair(self, pair, generation, current, rows, bindings):
        comparison = self.comparisons.get(pair) if pair.base != pair.head else None
        with self.store.connect() as db:
            rules = RecallPair(db, pair, comparison)
            items = []
            for row in rows:
                ident, version = row["claim_id"], row["version_id"]
                mapped, reasons, status = rules.evaluate(version, bindings[ident])
                blocked = _blocked_reason(current, row, pair.base, status)
                shown = _review(row, "shown_")
                item = {"unitId": row["unit_id"], "claimId": ident, "claimVersionId": version,
                        "currentVersionId": row["current_version_id"], "claimRevision": row["revision"],
                        "expectedReviewId": row["latest_review_id"], "text": row["text"],
                        "reviewState": "reviewed" if shown else "unreviewed", "latestReview": shown,
                        "baselineSnapshotId": pair.base, "evidenceStatus": status, "reasons": reasons,
                        "canReview": blocked is None, "reviewBlockedReason": blocked, "mappedBindings": mapped}
                item["displayDigest"] = key("knowledge-display", RULE_VERSION, pair.repo, pair.base,
                                            pair.head, generation, item)
                items.append(item)
        return items

    def recall(self, repo, head, *, base=None, unit=None, status="attention"):
        if status not in FILTERS:
            raise invalid("Choose a supported recall status")
        with self.store.connect() as db:
            db.execute("BEGIN")
            repository = _repository(db, repo)
            target = _published(db, repo, head)
            if base is not None:
                _published(db, repo, base)
            if unit is not None:
                _unit(db, repo, unit)
            rows = _claims(db, repo, unit=unit, base=base)
            included = [row for row in rows if row["version_id"] is not None]
            bindings = _selection_sources(db, included)
        generation = repository["generation"]
        current = head == repository["current_snapshot"]
        items = self._previews(repo, head, generation, current, included, bindings, base=base)
        counts = Counter(item["evidenceStatus"] for item in items)
        stale, insufficient = counts["potentially_stale"], counts["insufficient_evidence"]
        totals = {"total": len(items), "valid": counts["valid"], "stale": stale, "insufficient": insufficient,
                  "attention": stale + insufficient, "unreviewed": sum(item["reviewState"] == "unreviewed" for item in items)}
        chosen_status = FILTER_STATUS.get(status)
        return {"repoGeneration": generation, "targetSnapshotId": head, "targetCommit": target["commit_id"],
                "isCurrent": current, "ruleVersion": RULE_VERSION, "excludedNoBaselineCount": len(rows) - len(included),
                "counts": totals, "items": [item for item in items if (
                    status == "all"
                    or (status == "attention" and item["evidenceStatus"] != "valid")
                    or (status == "unreviewed" and item["reviewState"] == "unreviewed")
                    or item["evidenceStatus"] == chosen_status
                )]}

    def review_batch(self, repo, body):
        selections = sorted(body.items, key=lambda item: item.claimId)
        request_digest = key("knowledge-review", repo, body.repoPath, body.targetSnapshotId, body.repoGeneration,
                             [item.model_dump() for item in selections])
        with self.store.connect() as db:
            if replay := _replay(db, repo, body.requestId, request_digest):
                return replay
            selected = {item.claimId: item for item in selections}
            if len(selected) != len(selections) or "*" in selected:
                raise invalid("Select distinct claims explicitly")
            _repository(db, repo)
        with self.store.reserve_review(repo), self.store.connect() as db:
            db.execute("BEGIN")
            if replay := _replay(db, repo, body.requestId, request_digest):
                return replay
            head, rows = _review_state(db, repo, body, selected)
            sources = _selection_sources(db, rows)
        # Compare immutable snapshots outside the repository lock. Other
        # reviews or a successful refresh invalidate the final CAS below.
        previews = self._previews(repo, head["id"], body.repoGeneration, True, rows, sources)
        with self.store.reserve_review(repo):
            with self.store.connect() as db:
                db.execute("BEGIN")
                if replay := _replay(db, repo, body.requestId, request_digest):
                    return replay
                _review_state(db, repo, body, selected)
                _verify_display(db, head["id"], selected, previews)
            root, git_dir, _common = Repo.locate(Path(body.repoPath))
            if Repo.id_for(root) != repo:
                raise MentorError("INVALID_REPO", "Choose the Git root associated with this repository", 422)
            if Repo.check_state(root, git_dir) != head["commit_id"]:
                raise MentorError("INPUT_CHANGED", "The clean HEAD must match the target snapshot commit")
            with self.store.connect(write=True) as db:
                if replay := _replay(db, repo, body.requestId, request_digest):
                    return replay
                _review_state(db, repo, body, selected)
                return _write_reviews(db, repo, body, previews, request_digest)
