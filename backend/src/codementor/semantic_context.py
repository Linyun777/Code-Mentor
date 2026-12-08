import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass
from os.path import commonprefix

from .comparison import Comparisons
from .errors import MentorError
from .evolution import Pair
from .knowledge import Knowledge, _published, _repository
from .knowledge_recall import SIDES, evidence_ref
from .protocol import Range, check_relative
from .query import DEFAULT_KINDS, Queries, _placeholders, missing
from .repository import SourceRanges, disclosed_path
from .semantic_policy import BUDGET, POLICY_HASH, Disclosure, Withheld, parse_card, request_bytes
from .semantic_views import ClaimSubject, Subject
from .store import key

FACT_TEXT = {
    "bound_evidence": "此处是该主张绑定的源码证据。",
    "body_changed": "对应声明的实现发生变化。",
    "contract_changed": "对应声明的契约发生变化。",
    "file_moved": "对应声明所在的文件发生移动。",
    "edge_added": "新增一处确定的调用、构造或渲染关系。",
    "edge_removed": "移除一处确定的调用、构造或渲染关系。",
    "relations_changed": "对应声明的确定性关系发生变化。",
    "site_changed": "同一位置对齐的调用点发生变化。",
    "static_impact": "此站点通向确定的变化，实际影响需复核。",
    "entry_declaration": "这是所选快照中的入口声明。",
    "entry_call": "此处是入口直接发出的确定调用、构造或渲染站点。",
    "test_source": "此处存在绑定的测试源码，执行状态未知。",
}
DIRECT = ("contract_changed", "body_changed", "file_moved", "relations_changed", "site_changed")
ROLE_ORDER = ("direct_impl", "contract", "boundary", "test")
LIMITS = ("missing_side", "unresolved", "conflict", "unknown_dimension", "excerpt_truncated", "optional_omitted")


@dataclass(frozen=True)
class Display:
    subject: Subject
    digest: str
    base: str
    head: str
    item: dict | None = None
    declaration: dict | None = None
    claim_guard: tuple | None = None


@dataclass(frozen=True)
class Candidate:
    code: str
    role: str
    base: str
    head: str
    old: dict | None
    new: dict | None
    change_id: str | None = None
    impact: bool = False
    cross_package: bool = False

    @property
    def refs(self):
        return self.old, self.new

    @property
    def anchors(self):
        return tuple((ref["snapshotId"], ref["evidenceId"]) if ref else None for ref in self.refs)

    @property
    def identity(self):
        return self.code, self.base, self.head, self.anchors, self.change_id

    @property
    def order(self):
        pins = tuple((side, ref["path"], ref["range"]["startOffset"], ref["range"]["endOffset"], ref["evidenceId"])
                     for side, ref in zip(SIDES, self.refs) if ref)
        return not self.cross_package, ROLE_ORDER.index(self.role), pins, self.code, self.change_id or ""


@dataclass(frozen=True)
class Anchor:
    text: str
    ranges: SourceRanges
    offset: int
    whole_file: bool

    def clip(self, focus: int, limit: int = BUDGET.maxExcerptBytes):
        raw = self.text.encode()
        focus_bytes = len(self.text[:focus].encode())
        end = min(len(raw), max(0, focus_bytes - limit // 2) + limit)
        start = max(0, end - limit)
        while start < end and (raw[start] & 0xC0 == 0x80 or raw[start - 1:start + 1] == b"\r\n"):
            start += 1
        while end < len(raw) and (raw[end] & 0xC0 == 0x80 or raw[end - 1:end + 1] == b"\r\n"):
            end -= 1
        if self.whole_file and start == 0 and end == len(raw):
            # Retain a continuous proper subset. In a single-line declaration the
            # first token is normally a modifier or a declaration keyword.
            tokens = self.text.split(maxsplit=1)
            if len(tokens) != 2:
                raise Withheld("insufficient_context")
            start = len(self.text[:self.text.index(tokens[1], self.text.index(tokens[0]) + len(tokens[0]))].encode())
        excerpt = raw[start:end].decode()
        if not excerpt.strip():
            raise Withheld("insufficient_context")
        excerpt_start = self.offset + len(raw[:start].decode().encode("utf-16-le")) // 2
        excerpt_end = excerpt_start + len(excerpt.encode("utf-16-le")) // 2
        start_line, start_column = self.ranges.position(excerpt_start)
        end_line, end_column = self.ranges.position(excerpt_end)
        return excerpt, Range(
            startOffset=excerpt_start, endOffset=excerpt_end,
            startLineNumber=start_line, startColumn=start_column, endLineNumber=end_line, endColumn=end_column,
        ).model_dump()


@dataclass(frozen=True)
class Prepared:
    display: Display
    model: str
    body: bytes
    digest: str
    citations: list[dict]
    facts: list[dict]
    disclosure: Disclosure
    limitations: list[str]
    omitted: int
    edge_changed: bool

    def card(self, text: str | None):
        allowed = {fact["factId"]: set(fact["evidenceKeys"]) for fact in self.facts}
        output = parse_card(text, allowed, self.disclosure)
        data = output.model_dump()
        suggested = data.pop("priority")
        override = None
        if self.display.item is None:
            suggested = data["priorityReason"] = None
        elif suggested == "low":
            rules = {reason["ruleCode"] for reason in self.display.item["reasons"]}
            supported = {"file_moved", "body_changed"}
            codes = {fact["factId"]: fact["code"] for fact in self.facts}
            cited = data["priorityReason"]["factIds"]
            if "contract_changed" in rules:
                override = "contract_changed"
            elif self.edge_changed:
                override = "edge_changed"
            elif "unknown_dimension" in self.limitations:
                override = "unknown_dimension"
            elif self.limitations:
                override = "incomplete_context"
            elif not rules or not rules <= supported or any(codes[ident] not in supported for ident in cited):
                override = "unsupported_low"
        selected = {fact["factId"] for fact in data["facts"]}
        citations = [ref for ref in self.citations if ref["factId"] in selected]
        return {**data, "suggestedPriority": suggested, "effectivePriority": "normal" if override else suggested,
                "priorityOverrideReason": override, "coreLimitations": self.limitations}, citations


def _claim_guard(db, repo, claim, unit):
    row = db.execute("""
        SELECT r.generation, c.current_version_id, c.revision, c.latest_review_id
        FROM claims c JOIN repos r ON r.id=c.repo_id WHERE c.repo_id=? AND c.id=? AND c.unit_id=?
    """, (repo, claim, unit)).fetchone()
    return tuple(row) if row else None


def _entry_display(db, repo, subject):
    snap, symbol = subject.snapshotId, subject.symbolId
    _published(db, repo, snap)
    row = db.execute("""
        SELECT e.id, e.path, e.span, e.blocked_rule, e.blob_hash, f.content_hash
        FROM symbols s JOIN evidence e ON e.snapshot_id=s.snapshot_id AND e.id=s.declared_by
        JOIN files f ON f.snapshot_id=e.snapshot_id AND f.path=e.path
        WHERE s.snapshot_id=? AND s.id=?
    """, (snap, symbol)).fetchone()
    if row is None:
        raise missing("Symbol")
    ref = evidence_ref(snap, row["id"], "symbol", symbol, row["path"], json.loads(row["span"]),
                       row["blocked_rule"] is not None)
    digest = key("semantic-entry", repo, ref, row["content_hash"], row["blob_hash"], row["blocked_rule"])
    return Display(subject, digest, snap, snap, declaration=ref)


def _reason_candidate(reason, cross_package):
    role, code = reason["role"], reason["ruleCode"]
    if code.startswith("edge_"):
        role = "test" if role == "test" else "boundary"
    test = role == "test"
    return Candidate("test_source" if test else code, role, reason["base"], reason["head"], reason["old"], reason["new"],
                     None if test else reason["changeId"], not test and reason["impactAvailable"], cross_package)


def _readable_range(span, blocked):
    sections = []
    start, end = span.startOffset, span.endOffset
    for left, right in sorted(blocked):
        if start < right and left < end:
            if start < left:
                sections.append((start, left))
            start = right
    if start < end:
        sections.append((start, end))
    if not sections:
        raise Withheld("insufficient_evidence")
    return max(sections, key=lambda offsets: offsets[1] - offsets[0])


class SemanticContext:
    def __init__(self, store, knowledge: Knowledge, comparisons: Comparisons):
        self.store, self.knowledge, self.comparisons = store, knowledge, comparisons
        self.queries = Queries(store)

    def display(self, repo, subject):
        if isinstance(subject, ClaimSubject):
            result = self.knowledge.recall(repo, subject.head, base=subject.base, unit=subject.unitId, status="all")
            for item in result["items"]:
                if item["claimId"] == subject.claimId:
                    guard = (result["repoGeneration"], item["currentVersionId"], item["claimRevision"],
                             item["expectedReviewId"])
                    return Display(subject, item["displayDigest"], item["baselineSnapshotId"], subject.head,
                                   item=item, claim_guard=guard)
            with self.store.connect() as db:
                if _claim_guard(db, repo, subject.claimId, subject.unitId) is None:
                    raise missing("Claim")
            raise Withheld("not_in_baseline")
        with self.store.connect() as db:
            return _entry_display(db, repo, subject)

    @staticmethod
    def unchanged(db, repo, display):
        # Publication and immutable evidence are already checked by display().
        # A short write transaction closes the gap for mutable knowledge pointers.
        subject = display.subject
        if isinstance(subject, ClaimSubject):
            return _claim_guard(db, repo, subject.claimId, subject.unitId) == display.claim_guard
        try:
            return _entry_display(db, repo, subject).digest == display.digest
        except MentorError as error:
            if error.status == 404:
                return False
            raise

    def _entry_candidates(self, display):
        subject = display.subject
        required = [Candidate("entry_declaration", "direct_impl", display.base, display.head, None, display.declaration)]
        optional, limits = [], set()
        with self.store.connect() as db:
            rows = db.execute(f"""
                SELECT s.id, s.path, s.evidence_id, s.conflict, s.resolution, s.target_id, e.span, e.blocked_rule
                FROM sites s JOIN evidence e ON e.snapshot_id=s.snapshot_id AND e.id=s.evidence_id
                WHERE s.snapshot_id=? AND s.source_id=? AND s.kind IN ({_placeholders(DEFAULT_KINDS)})
            """, (subject.snapshotId, subject.symbolId, *DEFAULT_KINDS))
            for row in rows:
                if row["conflict"]:
                    limits.add("conflict")
                elif not row["target_id"] or row["resolution"] != "static_declaration":
                    limits.add("unresolved")
                else:
                    ref = evidence_ref(display.head, row["evidence_id"], "site", row["id"], row["path"],
                                       json.loads(row["span"]), row["blocked_rule"] is not None)
                    optional.append(Candidate("entry_call", "boundary", display.base, display.head, None, ref))
        return required, optional, limits, False

    def _claim_candidates(self, repo, display):
        item = display.item
        if item["evidenceStatus"] == "valid":
            raise Withheld("no_change")
        if item["evidenceStatus"] != "potentially_stale":
            raise Withheld("insufficient_evidence")
        graph = self.comparisons.get(Pair(repo, display.base, display.head)).graph
        reasons, limits, edge_changed = [], set(), False
        for reason in item["reasons"]:
            code = reason["ruleCode"]
            if reason["unknownDimension"]:
                limits.add("unknown_dimension")
            if code == "program_conflict":
                limits.add("conflict")
            if code == "observation_changed":
                limits.add("unresolved")
            if code not in FACT_TEXT or not (reason["old"] or reason["new"]):
                continue
            edge = graph.edges.get(reason["changeId"]) if graph and reason["objectKind"] == "edge" else None
            changed = code in ("edge_added", "edge_removed") or bool(edge and edge["change"] in ("added", "removed"))
            edge_changed |= changed
            ref = (edge["new"] or edge["old"]) if edge else None
            cross_package = bool(ref and ref["source"]["packageId"] != ref["target"]["packageId"])
            reasons.append((_reason_candidate(reason, changed and cross_package and code != "static_impact"), code))
        required = []
        for binding in item["mappedBindings"]:
            old, new, role = binding["source"], binding["target"], binding["role"]
            if old is None or new is None:
                raise Withheld("insufficient_evidence")
            candidate = Candidate("test_source" if role == "test" else "bound_evidence", role,
                                  display.base, display.head, old, new)
            matches = [(reason, code) for reason, code in reasons if code in DIRECT
                       and (reason.role, reason.anchors) == (role, candidate.anchors)]
            required.append(min(matches, key=lambda pair: DIRECT.index(pair[1]))[0] if matches else candidate)
        if not required:
            raise Withheld("insufficient_evidence")
        # A direct change may also be seen while walking its own impact root.
        direct = {(fact.change_id, fact.anchors) for fact, code in reasons if code != "static_impact"}
        optional = [fact for fact, code in reasons
                    if code != "static_impact" or (fact.change_id, fact.anchors) not in direct]
        return required, optional, limits, edge_changed

    def prepare(self, repo, display, *, model: str, api_key: str | None):
        if display.item is not None:
            needs, extras, limits, edge_changed = self._claim_candidates(repo, display)
        else:
            needs, extras, limits, edge_changed = self._entry_candidates(display)
        with self.store.connect() as db:
            paths = [row[0] for row in db.execute("""
                SELECT path FROM tracked_files WHERE snapshot_id IN (?,?)
                UNION SELECT path FROM files WHERE snapshot_id IN (?,?)
            """, (display.base, display.head, display.base, display.head))]
        disclosure = Disclosure(paths, api_key=api_key)
        blocked = defaultdict(set)
        for candidate in extras:
            for ref in candidate.refs:
                if ref and ref["availability"] == "blocked":
                    span = ref["range"]
                    blocked[ref["snapshotId"], ref["path"]].add((span["startOffset"], span["endOffset"]))
        data = {"kind": display.subject.kind}
        if display.item is not None:
            data["claimText"] = display.item["text"]
            disclosure.check(data["claimText"])
        facts, citations, sent, hashes = [], [], {}, {}
        seen, omitted = set(), 0
        data.update(facts=facts, excerpts=[])
        for required, candidates in ((True, needs), (False, extras)):
            for candidate in sorted(candidates, key=lambda value: value.order):
                if candidate.identity in seen:
                    continue
                seen.add(candidate.identity)
                try:
                    added, citation, fact = self._select(candidate, disclosure, blocked, sent, len(facts) + 1)
                    excerpts = [*sent.values(), *added.values()]
                    trial = request_bytes(
                        {**data, "facts": [*facts, fact], "excerpts": [value[0] for value in excerpts]}, model=model,
                    )
                    if len(trial) > BUDGET.maxRequestBytes:
                        raise Withheld("insufficient_context")
                except Withheld:
                    if required:
                        raise
                    omitted += 1
                    continue
                sent.update(added)
                facts.append(fact)
                citations.append(citation)
                if display.item is not None and (candidate.old is None or candidate.new is None):
                    limits.add("missing_side")
        for excerpt, ref in sent.values():
            hashes[ref["evidenceKey"]] = hashlib.sha256(excerpt["text"].encode()).hexdigest()
            if ref["excerptRange"] is not None:
                limits.add("excerpt_truncated")
        if omitted:
            limits.add("optional_omitted")
        data["excerpts"] = [excerpt for excerpt, _ in sent.values()]
        body = request_bytes(data, model=model)
        if api_key and api_key.encode("ascii") in body:
            raise Withheld("policy_blocked", "policy:api_key")
        for excerpt in data["excerpts"]:
            disclosure.check(excerpt["text"], source=True)
        digest = key("semantic-context", repo, display.subject.model_dump(), display.digest,
                     display.claim_guard, display.base, display.head, POLICY_HASH,
                     hashlib.sha256(body).hexdigest(), hashes, citations)
        return Prepared(display, model, body, digest, citations, facts, disclosure,
                        [flag for flag in LIMITS if flag in limits], omitted, edge_changed)

    def _select(self, candidate, disclosure, blocked, already, index):
        refs = {side: ref for side, ref in zip(SIDES, candidate.refs) if ref}
        keys = {side: (side, ref["snapshotId"], ref["evidenceId"]) for side, ref in refs.items()}
        if len(already) + sum(key not in already for key in keys.values()) > BUDGET.maxExcerpts:
            raise Withheld("insufficient_context")
        fresh = {
            side: self._anchor(ref, disclosure, blocked[ref["snapshotId"], ref["path"]])
            for side, ref in refs.items() if keys[side] not in already
        }
        texts = {side: anchor.text for side, anchor in fresh.items()}
        offsets = dict.fromkeys(fresh, 0)
        if len(texts) == 2 and texts["old"] != texts["new"]:
            if candidate.code == "body_changed":
                suffix = len(commonprefix([text[::-1] for text in texts.values()]))
                offsets = {side: len(text) - suffix for side, text in texts.items()}
            elif candidate.code == "contract_changed":
                offsets = dict.fromkeys(fresh, len(commonprefix(list(texts.values()))))
        added, mapped = {}, dict.fromkeys(SIDES)
        for side, ref in refs.items():
            pin = keys[side]
            if pin in already:
                _, mapped[side] = already[pin]
                continue
            text, span = fresh[side].clip(offsets[side])
            disclosure.check(text, source=True)
            ident = f"E{len(already) + len(added) + 1}"
            excerpt = {"evidenceKey": ident, "role": candidate.role, "side": side, "text": text}
            cited = {**ref, "evidenceKey": ident, "role": candidate.role, "excerptRange": span if span != ref["range"] else None}
            added[pin] = excerpt, cited
            mapped[side] = cited
        ident = f"F{index}"
        fact = {"factId": ident, "code": candidate.code,
                "evidenceKeys": [ref["evidenceKey"] for ref in mapped.values() if ref]}
        citation = {"factId": ident, "factText": FACT_TEXT[candidate.code], "base": candidate.base, "head": candidate.head,
                    "changeId": candidate.change_id, "impactAvailable": candidate.impact, **mapped}
        return added, citation, fact

    def _anchor(self, ref, disclosure, blocked):
        if ref["availability"] != "available":
            raise Withheld("insufficient_evidence")
        try:
            path = check_relative(ref["path"])
        except ValueError:
            raise Withheld("policy_blocked", "policy:evidence_path") from None
        if not disclosed_path(path):
            raise Withheld("policy_blocked", "policy:evidence_path")
        try:
            source = self.queries.evidence(ref["snapshotId"], ref["evidenceId"])
        except MentorError as error:
            if error.status in (404, 409):
                raise Withheld("insufficient_evidence") from None
            raise
        span = Range.model_validate(source["range"])
        ranges = SourceRanges(source["text"])
        if source["path"] != path or source["range"] != ref["range"] or not ranges.valid(span):
            raise Withheld("insufficient_evidence")
        # An unavailable optional site can be nested in an otherwise readable
        # declaration. Select a continuous span that leaves that site out.
        start, end = _readable_range(span, blocked)
        try:
            text = source["text"].encode("utf-16-le")[2 * start:2 * end].decode("utf-16-le")
        except UnicodeDecodeError:
            raise Withheld("insufficient_evidence") from None
        disclosure.check(text, source=True)
        return Anchor(text, ranges, start, text.strip() == source["text"].strip())
