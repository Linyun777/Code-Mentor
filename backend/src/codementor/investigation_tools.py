"""Capabilities and the evidence ledger live for one authorized snapshot pair."""

import hashlib
import json
import re
from difflib import SequenceMatcher
from uuid import uuid4

from .comparison import impact_roots
from .errors import MentorError
from .evolution import Pair
from .investigation_policy import (
    POLICY_HASH,
    TOOL_REFERENCES,
    Candidate,
    Change,
    Changes,
    Explore,
    Ref,
    Report,
    ResponseError,
    Review,
)
from .investigation_store import event
from .knowledge import _published
from .knowledge_recall import evidence_ref
from .protocol import Range, check_relative
from .query import DEFAULT_KINDS, invalid, missing
from .repository import SourceRanges, disclosed_path
from .semantic_context import Anchor, _readable_range
from .semantic_policy import Disclosure, InvalidCard, Withheld, _plain_text
from .semantic_views import ClaimSubject
from .store import dump, key

MAX_NEIGHBORS = 12
REPORT_LOCATION = re.compile(
    r"\bL\d+\b|\b(?:lines?|columns?|offsets?)\s*[:#]?\s*\d"
    r"|第\s*\d+\s*[行列]|(?:行号|列号|偏移)\s*[:：]?\s*\d"
    r"|\b(?:evidenceId|snapshotId|claimVersionId|reviewId|changeId)\b",
    re.IGNORECASE,
)


def validate_report_text(text: str, disclosure: Disclosure, excerpts: list[str]):
    _plain_text(text, disclosure)
    if REPORT_LOCATION.search(text):
        raise InvalidCard("invalid_output")
    flat = " ".join(text.split())
    if len(flat) >= 48 and any(
        SequenceMatcher(None, flat, excerpt, autojunk=False).find_longest_match().size >= 48
        for excerpt in excerpts
    ):
        raise InvalidCard("invalid_output")


class InvestigationDisclosure(Disclosure):
    def block_reason(self, text: str, *, source: bool = False) -> str | None:
        if code := super().block_reason(text, source=source):
            return code
        if re.search(r"(?<![0-9a-f])[0-9a-f]{7,}(?![0-9a-f])", text, re.I):
            return "policy:fingerprint"
        if re.search(r"(?:https?|ssh|git)://|git@[^ ]+:", text, re.I):
            return "policy:remote_address"
        return None


def disclosure_for(db, repo, base, head, *, api_key):
    paths = [
        r[0]
        for r in db.execute(
            """SELECT path FROM tracked_files WHERE snapshot_id IN (?,?)
        UNION SELECT path FROM files WHERE snapshot_id IN (?,?)""",
            (base, head, base, head),
        )
    ]
    paths.extend(r[0] for r in db.execute("SELECT name FROM repos WHERE id=?", (repo,)))
    return InvestigationDisclosure(paths, api_key=api_key)


def scope_for(context, repo, body, *, api_key):
    sub = body.modeSubject
    if not isinstance(
        sub, {"explore": Explore, "explain_changes": Changes, "review_knowledge": Review}[body.mode]
    ):
        raise invalid("Choose a subject for the selected mode")
    base, head = (sub.snapshotId, sub.snapshotId) if isinstance(sub, Explore) else (sub.base, sub.head)
    roots, facts, reason, guard = [], {}, None, None
    row_change, impact_available = None, False
    with context.store.connect() as db:
        prints = {}
        for snap in (base, head):
            _published(db, repo, snap)
            prints[snap] = db.execute("SELECT fingerprint FROM snapshots WHERE id=?", (snap,)).fetchone()[0]
        disclosure = disclosure_for(db, repo, base, head, api_key=api_key)
        if (
            not body.question.strip()
            or disclosure.blocked(body.question)
            or re.search(r"[0-9a-fA-F]{7,}", body.question)
        ):
            raise invalid("Question contains restricted content")
    if isinstance(sub, Explore):
        roots.append(("new", "symbol", sub.symbolId, "direct_impl", "F1"))
    elif isinstance(sub, Review):
        try:
            display = context.display(repo, ClaimSubject(kind="claim", **sub.model_dump()))
        except Withheld:
            raise MentorError("SUPERSEDED", "The selected claim is absent from this baseline") from None
        item = display.item
        if display.digest != sub.displayDigest or item["claimVersionId"] != sub.claimVersionId:
            raise MentorError("SUPERSEDED", "The review changed")
        guard = list(display.claim_guard)
        facts = {
            "reasons": [r["ruleCode"] for r in item["reasons"]],
            "canReview": item["canReview"],
            "evidenceStatus": item["evidenceStatus"],
        }
        reason = {"valid": "no_change", "potentially_stale": None}.get(
            item["evidenceStatus"], "insufficient_evidence"
        )
        for index, binding in enumerate(item["mappedBindings"], 1):
            for side, field in (("old", "source"), ("new", "target")):
                if ref := binding[field]:
                    roots.append((side, ref["anchorKind"], ref["anchorId"], binding["role"], f"F{index}"))
    else:
        if bool(sub.changeId) == bool(sub.symbolId):
            raise invalid("Select one change or symbol")
        pair = context.comparisons.get(Pair(repo, base, head))
        row = pair.rows["symbols"].get(sub.changeId)
        if sub.symbolId:
            row = next(
                (
                    v
                    for v in pair.rows["symbols"].values()
                    if any(v[s] and v[s]["symbolId"] == sub.symbolId for s in ("new", "old"))
                ),
                None,
            )
            with context.store.connect() as db:
                if not any(
                    db.execute(
                        "SELECT 1 FROM symbols WHERE snapshot_id=? AND id=?", (snap, sub.symbolId)
                    ).fetchone()
                    for snap in (head, base)
                ):
                    raise missing("Symbol")
        row_change = row["changeId"] if row else sub.changeId
        if row:
            impact_available = impact_roots("symbol", row) is not None
            if row["changes"] == ["unchanged"]:
                reason = "no_change"
            roots.extend((s, "symbol", row[s]["symbolId"], "direct_impl", "F1") for s in ("old", "new") if row[s])
        elif sub.changeId in pair.rows["edges"]:
            impact_available = impact_roots("edge", pair.rows["edges"][sub.changeId]) is not None
            for site in context.comparisons.sites(repo, base, head, sub.changeId, limit=1)["items"]:
                roots.extend(
                    (s, "site", site[s + "Site"]["siteId"], "boundary", "F1")
                    for s in ("old", "new")
                    if site[s + "Site"]
                )
        elif sub.symbolId or sub.changeId in pair.rows["files"] or sub.changeId in pair.rows["observations"]:
            reason = "no_change" if not pair.summary["summary"]["symbols"]["total"] else "insufficient_evidence"
        else:
            raise missing("Change")
    local_anchors = []
    packages = set(body.packageIds)
    with context.store.connect() as db:
        known = {r[0] for r in db.execute("SELECT id FROM packages WHERE snapshot_id IN (?,?)", (base, head))}
        if packages - known:
            raise invalid("Unrecognized package")
        for side, kind, ident, role, fact_id in roots:
            table = "symbols" if kind == "symbol" else "sites"
            col = "declared_by" if kind == "symbol" else "evidence_id"
            row = db.execute(
                f"""SELECT f.package_id,e.* FROM {table} a JOIN files f USING(snapshot_id,path)
                JOIN evidence e ON e.snapshot_id=a.snapshot_id AND e.id=a.{col}
                WHERE a.snapshot_id=? AND a.id=?""",
                (base if side == "old" else head, ident),
            ).fetchone()
            if row is None:
                raise missing("Subject anchor")
            if body.packageIds and row[0] not in body.packageIds:
                raise invalid("Scope excludes the selected anchor")
            packages.add(row[0])
            if disclosed_path(row["path"]):
                ref = evidence_ref(
                    row["snapshot_id"],
                    row["id"],
                    kind,
                    ident,
                    row["path"],
                    json.loads(row["span"]),
                    row["blocked_rule"],
                )
                local_anchors.append(dict(ref, factId=fact_id, side=side, role=role))
    scope = dict(
        changeId=row_change,
        impactAvailable=impact_available,
        mode=body.mode,
        modeSubject=sub.model_dump(),
        questionDigest=key(body.question),
        anchors=local_anchors,
        base=base,
        head=head,
        fingerprints=prints,
        packageIds=sorted(packages, key=str),
        maxTurns=body.maxTurns,
        guard=guard,
        policyHash=POLICY_HASH,
    )
    return scope, roots, facts, reason, disclosure


class ExcerptUnavailable(Withheld):
    """A verified anchor has no additional readable excerpt."""

    def __init__(self, reason, code="evidence_unavailable"):
        super().__init__(reason)
        self.code = code


class Gateway:
    def __init__(self, context, repo, run, scope, disclosure, scope_tag):
        self.context, self.repo, self.run, self.scope = context, repo, run, scope
        self.disclosure, self.scope_tag = disclosure, scope_tag
        self.token = uuid4().hex
        self.handles, self.reverse, self.entries, self.intervals = {}, {}, {}, {}
        self.store = context.store
        self.limits = scope["limits"]
        self.step = 0

    def handle(self, kind, side, ident, role, depth):
        value = (kind, side, ident, role)
        if value not in self.reverse:
            name = f"{kind}_{len(self.handles) + 1}"
            self.reverse[value] = name
            self.handles[name] = (*value, depth)
        else:
            name = self.reverse[value]
            if depth < self.handles[name][-1]:
                self.handles[name] = (*value, depth)
        return self.reverse[value]

    def preflight(self, name, args, delivered):
        if (
            name == "inspect_change" and (self.scope["mode"] != "explain_changes" or not self.scope["changeId"])
            or name == "inspect_claim" and self.scope["mode"] != "review_knowledge"
            or name == "search_symbols" and args.get("side") == "old" and self.scope["mode"] == "explore"
        ):
            raise Withheld("out_of_scope")
        field, kinds = TOOL_REFERENCES.get(name, (None, ()))
        if field not in args:
            return
        handle = args[field]
        if not isinstance(handle, str) or handle not in delivered or handle not in self.handles:
            raise Withheld("out_of_scope")
        kind, side, ident, _, depth = self.handles[handle]
        if kind not in kinds or depth > self.limits["maxHops"]:
            raise Withheld("out_of_scope")
        if name == "read_evidence" and args.get("side") in ("old", "new") and args["side"] != side:
            raise Withheld("invalid_citation")
        if kind in ("sym", "site"):
            ref = self.anchor(handle)
            reads_declaration = name == "inspect_symbol" and args.get("purpose") != "test"
            if reads_declaration or name == "read_evidence":
                self.check_disclosure(ref)
        if name == "inspect_change" and args.get("view") == "impact":
            pair = self.context.comparisons.get(Pair(self.repo, self.scope["base"], self.scope["head"]))
            edge = pair.rows["edges"].get(ident)
            if edge and any(
                edge[s] and edge[s]["target"]["packageId"] not in self.scope["packageIds"] for s in ("new", "old")
            ):
                raise Withheld("out_of_scope")

    @staticmethod
    def exposed_handles(data):
        """Collect capabilities from protocol slots, never from labels or source text."""
        return {
            item if isinstance(item, str) else item["anchor"]
            for field in ("anchors", "bindings")
            for item in data.get(field, ())
        } | {
            item if isinstance(item, str) else item["symbol"] for item in data.get("symbols", ())
        } | {
            item[field] for item in data.get("neighbors", ()) for field in ("symbol", "site")
        } | {
            item[field] for row in data.get("sites", ()) for item in row.values() for field in ("site", "target")
        } | {data[field] for field in ("change", "claim") if field in data}

    def anchor(self, name):
        kind, side, ident, role, depth = self.handles[name]
        snap = self.scope["head" if side == "new" else "base"]
        table, column = {"sym": ("symbols", "declared_by"), "site": ("sites", "evidence_id")}[kind]
        with self.store.connect() as db:
            row = db.execute(
                f"""SELECT e.*, f.package_id FROM {table} a JOIN evidence e
                ON e.snapshot_id=a.snapshot_id AND e.id=a.{column} JOIN files f ON f.snapshot_id=e.snapshot_id
                AND f.path=e.path JOIN snapshots s ON s.id=e.snapshot_id
                WHERE a.id=? AND a.snapshot_id=? AND s.repo_id=? AND s.state='published'""",
                (ident, snap, self.repo),
            ).fetchone()
            if not row or depth > self.limits["maxHops"] or row["package_id"] not in self.scope["packageIds"]:
                raise Withheld("out_of_scope")
            ref = evidence_ref(
                snap,
                row["id"],
                "symbol" if kind == "sym" else "site",
                ident,
                row["path"],
                json.loads(row["span"]),
                row["blocked_rule"],
            )
            return dict(ref, role=role, side=side)

    def _source(self, ref):
        try:
            source = self.context.queries.evidence(ref["snapshotId"], ref["evidenceId"])
        except MentorError as error:
            if error.status == 409 and error.code == "EVIDENCE_UNAVAILABLE":
                raise ExcerptUnavailable("insufficient_evidence") from None
            if error.status == 404:
                raise Withheld("invalid_citation") from None
            raise
        if (source["snapshotId"], source["path"], source["range"]) != (
            ref["snapshotId"], ref["path"], ref["range"],
        ):
            raise Withheld("invalid_citation")
        return source["text"]

    @staticmethod
    def check_disclosure(ref):
        path = ref["path"]
        try:
            check_relative(path)
        except ValueError:
            raise Withheld("policy_blocked", "policy:evidence_path") from None
        if not disclosed_path(path):
            raise Withheld("policy_blocked", "policy:evidence_path")
        if ref["availability"] != "available":
            raise Withheld("policy_blocked", "policy:evidence_unavailable")

    def read(self, name, side):
        ref = self.anchor(name)
        if ref["side"] != side:
            raise Withheld("invalid_citation")
        self.check_disclosure(ref)
        snap, path = ref["snapshotId"], ref["path"]
        for alias, (old, _, _) in self.entries.items():
            if (old["snapshotId"], old["evidenceId"], old["side"]) != (snap, ref["evidenceId"], side):
                continue
            if old["range"] != ref["range"] or old["path"] != path:
                raise Withheld("invalid_citation")
            if (old["anchorId"], old["anchorKind"]) == (ref["anchorId"], ref["anchorKind"]) and (
                ref["role"] not in old["roles"]
            ):
                with self.store.connect(write=True) as db:
                    self.require_running(db)
                    old["roles"].append(ref["role"])
                    db.execute(
                        "UPDATE investigation_evidence SET ref=? WHERE run_id=? AND alias=?",
                        (dump(old), self.run, alias),
                    )
            return {"evidenceKey": alias, "newEvidence": False, "reason": "already_read"}
        if len(self.entries) >= self.limits["maxExcerpts"]:
            raise ExcerptUnavailable("insufficient_context", "excerpt_limit")

        with self.store.connect() as db:
            restricted = [
                json.loads(r[0])
                for r in db.execute(
                    """SELECT span FROM evidence WHERE
                snapshot_id=? AND path=? AND blocked_rule IS NOT NULL""",
                    (snap, path),
                )
            ]
        blocked = [(span["startOffset"], span["endOffset"]) for span in restricted]
        source = self._source(ref)
        ranges = SourceRanges(source)
        span = Range.model_validate(ref["range"])
        if not ranges.valid(span):
            raise Withheld("invalid_citation")
        body = source.encode("utf-16-le")
        limit = min(self.limits["selectedExcerptBytes"], self.limits["maxExcerptBytes"])
        try:
            start, end = _readable_range(span, blocked)
            text = body[2 * start : 2 * end].decode("utf-16-le")
            self.disclosure.check(text, source=True)
            excerpt, span = Anchor(text, ranges, start, text.strip() == source.strip()).clip(0, limit)
        except UnicodeDecodeError:
            raise Withheld("invalid_citation") from None
        except Withheld as error:
            if str(error) in ("insufficient_context", "insufficient_evidence"):
                raise ExcerptUnavailable(str(error)) from None
            raise
        file_hash = hashlib.sha256(source.encode()).digest()
        used = self.intervals.setdefault(file_hash, [])
        left, right = span["startOffset"], span["endOffset"]
        # UTF-16 positions are monotone in UTF-8 bytes on valid scalar boundaries.
        end = 0
        for a, b in sorted([*used, (left, right)]):
            if a > end:
                break
            end = max(end, b)
        if end * 2 >= len(body):
            gap = left
            for a, b in sorted(used):
                if a <= gap < b:
                    gap = b
            # Leave the first previously hidden word (and its CRLF) private.
            suffix = body[2 * gap : 2 * right].decode("utf-16-le")
            cut = re.match(r"\s*\S+\s*", suffix)
            remain = suffix[cut.end() :] if cut else ""
            try:
                if remain.strip():
                    offset = right - len(remain.encode("utf-16-le")) // 2
                    excerpt, span = Anchor(remain, ranges, offset, False).clip(0, limit)
                elif left < gap:
                    excerpt, span = Anchor(
                        body[left * 2 : gap * 2].decode("utf-16-le"), ranges, left, False
                    ).clip(0, limit)
                else:
                    raise Withheld("insufficient_context")
            except Withheld:
                raise ExcerptUnavailable("insufficient_context") from None
        self.disclosure.check(excerpt, source=True)
        digest = hashlib.sha256(excerpt.encode()).hexdigest()
        alias = f"E{len(self.entries) + 1}"
        ref.update(
            excerptRange=span,
            evidenceKey=alias,
            roles=[ref["role"]],
            limitations=["excerpt_truncated"] if span != ref["range"] else [],
        )
        with self.store.connect(write=True) as db:
            self.require_running(db)
            db.execute(
                """INSERT INTO investigation_evidence VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)""",
                (
                    self.repo,
                    self.run,
                    alias,
                    snap,
                    ref["evidenceId"],
                    side,
                    dump(ref),
                    digest,
                    dump(span),
                    POLICY_HASH,
                    self.step,
                ),
            )
            phase = {"phase": "explore"} if self.step else {}
            event(db, self.run, "evidence_added", step=self.step, evidenceKey=alias, **phase)
        used.append((span["startOffset"], span["endOffset"]))
        self.entries[alias] = (ref, excerpt, digest)
        return {"evidenceKey": alias, "newEvidence": True}

    def require_running(self, db):
        if not db.execute(
            "SELECT 1 FROM investigation_runs WHERE id=? AND state='running'", (self.run,)
        ).fetchone():
            raise Withheld("cancelled")

    def execute(self, name, args):
        scope = self.scope
        if name == "read_evidence":
            return self.read(args.anchor, args.side)
        if name == "inspect_claim":
            if self.handles[args.claim][0] != "claim":
                raise Withheld("out_of_scope")
            return {**self.claim, "bindings": self.seeds[:8]}
        if name == "inspect_change":
            kind, _, change, _, _ = self.handles[args.change]
            if kind != "chg":
                raise Withheld("out_of_scope")
            pair = self.context.comparisons.get(Pair(self.repo, scope["base"], scope["head"]))
            symbol = pair.rows["symbols"].get(change)
            edge = pair.rows["edges"].get(change)
            if args.view == "summary":
                return {"changes": symbol["changes"] if symbol else [edge["change"]], "anchors": self.seeds[:8]}
            if args.view == "impact":
                data = self.context.comparisons.impact(self.repo, scope["base"], scope["head"], change, depth=1)
                nodes = []
                for node in data["nodes"]:
                    for s in ("old", "new"):
                        ref = node[s]
                        depth = node["depth"] + int(edge is not None)
                        if ref and ref["packageId"] in scope["packageIds"] and depth <= self.limits["maxHops"]:
                            nodes.append(
                                self.handle(
                                    "sym", s, ref["symbolId"], "direct_impl", depth
                                )
                            )
                        if len(nodes) == 8:
                            return {"symbols": nodes}
                return {"symbols": nodes}
            return {"sites": self.change_sites(pair, symbol, edge)}
        if name == "search_symbols":
            snap = scope["base" if args.side == "old" else "head"]
            if self.disclosure.blocked(args.query) or (scope["mode"] == "explore" and args.side == "old"):
                raise Withheld("out_of_scope")
            roots = [
                self.handles[r["anchor"]][2]
                for r in self.seeds
                if r["side"] == args.side and self.handles[r["anchor"]][0] == "sym"
            ]
            available = {ident: 0 for ident in roots}
            frontier = roots
            for depth in range(1, self.limits["maxHops"] + 1):
                next_nodes = set()
                for ident in frontier:
                    graph = self.context.queries.graph(snap, ident, direction="both", depth=1)
                    next_nodes.update(n["id"] for n in graph["nodes"] if n["packageId"] in scope["packageIds"])
                frontier = sorted(next_nodes - available.keys())
                available.update({ident: depth for ident in frontier})
            found = []
            for pkg in scope["packageIds"]:
                for row in self.context.queries.symbols(snap, args.query, pkg, args.kind, limit=200)["items"]:
                    if (
                        row["id"] in available
                        and row["packageId"] == pkg
                        and not self.disclosure.blocked(row["label"])
                    ):
                        found.append(
                            {
                                "symbol": self.handle(
                                    "sym", args.side, row["id"], "direct_impl", available[row["id"]]
                                ),
                                "package": self.handle("pkg", args.side, pkg, "", 0),
                                "label": row["label"],
                            }
                        )
            return {"symbols": found[:8]}
        kind, side, ident, role, depth = self.handles[args.symbol]
        if kind != "sym":
            raise Withheld("out_of_scope")
        if name == "inspect_symbol":
            if args.purpose == "test":
                return {
                    "anchors": [
                        r["anchor"]
                        for r in self.seeds
                        if self.handles[r["anchor"]][3] == "test" and self.handles[r["anchor"]][1] == side
                    ]
                }
            anchor_role = "contract" if args.purpose == "contract" else role
            handle = self.handle("sym", side, ident, anchor_role, depth)
            answer = {"anchors": [handle], "evidenceKey": None}
            try:
                answer.update(self.read(handle, side))
            except ExcerptUnavailable as error:
                if any(self.handles[seed["anchor"]][:3] == (kind, side, ident) for seed in self.seeds):
                    raise
                answer.update(anchors=[args.symbol], unavailableReason=error.code)
            if scope["mode"] in ("explore", "explain_changes") and args.purpose == "definition":
                answer["neighbors"] = self.neighbors(handle, "out", DEFAULT_KINDS)
            return answer
        return {"neighbors": self.neighbors(args.symbol, args.direction, (args.kind,))}

    def change_sites(self, pair, symbol, edge):
        scope = self.scope
        roots = {side: symbol[side]["symbolId"] for side in ("new", "old") if symbol and symbol[side]}
        edges = [edge] if edge else (pair.rows["edges"][eid] for eid in sorted(pair.graph.semantic_edge_changes))
        sites = []
        with self.store.connect() as db:
            for candidate in edges:
                if candidate["change"] == "uncertain" or (not edge and not any(
                    candidate[side] and candidate[side]["source"]["symbolId"] == ident for side, ident in roots.items()
                )):
                    continue
                for site in self.context.comparisons.sites(
                    self.repo, scope["base"], scope["head"], candidate["changeId"], limit=8
                )["items"]:
                    if site["siteStatus"] == "uncertain":
                        continue
                    row = {}
                    for side in ("old", "new"):
                        ref, relation = site[side + "Site"], candidate[side]
                        snap = scope["base" if side == "old" else "head"]
                        if not ref or not relation or ref["snapshotId"] != snap or not disclosed_path(ref["path"]):
                            continue
                        source, target = relation["source"], relation["target"]
                        if not edge and roots.get(side) != source["symbolId"]:
                            continue
                        if any(
                            endpoint["snapshotId"] != snap
                            or endpoint["packageId"] not in scope["packageIds"]
                            or not disclosed_path(endpoint["path"])
                            for endpoint in (source, target)
                        ) or self.disclosure.blocked(target["label"]):
                            continue
                        # Confirm the versioned relation and target availability from metadata alone.
                        visible = db.execute(
                            """SELECT 1 FROM sites g JOIN evidence e ON e.snapshot_id=g.snapshot_id
                            WHERE g.snapshot_id=? AND g.id=? AND g.source_id=? AND g.target_id=?
                            AND g.conflict=0 AND g.resolution='static_declaration'
                            AND e.id=? AND e.blocked_rule IS NULL""",
                            (snap, ref["siteId"], source["symbolId"], target["symbolId"], target["evidenceId"]),
                        ).fetchone()
                        if visible:
                            row[side] = {
                                "site": self.handle("site", side, ref["siteId"], "boundary", 1),
                                "target": self.handle("sym", side, target["symbolId"], "direct_impl", 1),
                            }
                    if row:
                        sites.append(row)
                    if len(sites) == 8:
                        return sites
        return sites

    def neighbors(self, handle, direction, kinds):
        _, side, ident, _, depth = self.handles[handle]
        if depth >= self.limits["maxHops"]:
            return []
        ref = self.anchor(handle)
        graph = self.context.queries.graph(
            ref["snapshotId"], ident, direction=direction, depth=1, kinds=kinds
        )
        nodes = {n["id"]: n for n in graph["nodes"]}
        found = []
        for edge in sorted(
            graph["edges"], key=lambda e: nodes[e["target"]]["packageId"] == nodes[e["source"]]["packageId"]
        ):
            other = nodes[edge["target" if direction == "out" else "source"]]
            if (
                other["packageId"] not in self.scope["packageIds"]
                or not disclosed_path(edge["sitePath"])
                or not disclosed_path(other["path"])
                or self.disclosure.blocked(other["label"])
            ):
                continue
            found.append(
                {
                    "label": other["label"],
                    "kind": edge["kind"],
                    "symbol": self.handle("sym", side, other["id"], "direct_impl", depth + 1),
                    "site": self.handle("site", side, edge["id"], "boundary", depth + 1),
                    "side": side,
                }
            )
            if len(found) == MAX_NEIGHBORS:
                break
        return found

    def seed_neighbors(self):
        navigation = []
        for seed in self.seeds:
            anchor = seed["anchor"]
            if self.handles[anchor][0] == "sym":
                for neighbor in self.neighbors(anchor, "out", DEFAULT_KINDS):
                    navigation.append(dict(neighbor, source=anchor))
                    if len(navigation) == MAX_NEIGHBORS:
                        return navigation
        return navigation

    def one_hop_anchors(self):
        # Expand only the original seeds. Navigation results never enter the frontier.
        for seed in self.seeds:
            anchor, side = seed["anchor"], seed["side"]
            if self.handles[anchor][0] == "sym":
                for direction in ("out", "in"):
                    for kind in DEFAULT_KINDS:
                        for neighbor in self.neighbors(anchor, direction, (kind,)):
                            yield neighbor["site"], side
                            yield neighbor["symbol"], side
            elif self.scope["changeId"]:
                change = self.handle("chg", "new", self.scope["changeId"], "", 0)
                sites = self.execute(
                    "inspect_change", Change(scopeTag=self.scope_tag, change=change, view="sites")
                )["sites"]
                for site in sites:
                    if side in site and site[side]["site"] == anchor:
                        yield site[side]["target"], side

    def read_one_hop(self):
        seen = {seed["anchor"] for seed in self.seeds}
        for handle, side in self.one_hop_anchors():
            if len(self.entries) >= self.limits["maxExcerpts"]:
                break
            if handle in seen:
                continue
            seen.add(handle)
            try:
                self.read(handle, side)
            except ExcerptUnavailable:
                continue

    def valid_ledger(self, db, turn):
        for alias, (ref, _, digest) in self.entries.items():
            kind = ref["anchorKind"]
            table, col = ("symbols", "declared_by") if kind == "symbol" else ("sites", "evidence_id")
            owned = db.execute(
                f"""SELECT 1 FROM investigation_evidence l
                JOIN {table} a ON a.snapshot_id=l.snapshot_id AND a.{col}=l.evidence_id
                JOIN evidence e ON e.snapshot_id=l.snapshot_id AND e.id=l.evidence_id
                WHERE l.run_id=? AND l.repo_id=? AND l.snapshot_id=? AND l.evidence_id=? AND l.side=?
                AND l.alias=? AND l.policy_hash=? AND l.excerpt_hash=? AND l.excerpt_range=?
                AND l.delivered_turn=? AND a.id=? AND e.blocked_rule IS NULL""",
                (
                    self.run,
                    self.repo,
                    ref["snapshotId"],
                    ref["evidenceId"],
                    ref["side"],
                    alias,
                    POLICY_HASH,
                    digest,
                    dump(ref["excerptRange"]),
                    turn,
                    ref["anchorId"],
                ),
            ).fetchone()
            if not owned:
                return False
        return True

    def verify_excerpts(self):
        for ref, excerpt, digest in self.entries.values():
            self.disclosure.check(excerpt, source=True)
            try:
                source = self._source(ref)
            except ExcerptUnavailable:
                raise Withheld("invalid_citation") from None
            span = ref["excerptRange"]
            raw = source.encode("utf-16-le")[2 * span["startOffset"] : 2 * span["endOffset"]]
            try:
                fingerprint = hashlib.sha256(raw.decode("utf-16-le").encode()).hexdigest()
            except UnicodeDecodeError:
                raise Withheld("invalid_citation") from None
            if fingerprint != digest:
                raise Withheld("invalid_citation")

    def validate_report(self, generated, delivered):
        self.verify_excerpts()
        excerpts = [e[1] for e in self.entries.values()]

        def resolve(r):
            if delivered.get(r.evidenceKey) != r.side:
                raise Withheld("invalid_citation")
            ref, _, _ = self.entries[r.evidenceKey]
            if ref["side"] != r.side:
                raise Withheld("invalid_citation")
            return ref

        def plain(text):
            try:
                validate_report_text(text, self.disclosure, excerpts)
            except InvalidCard as error:
                code = "policy_blocked" if error.reason == "policy_blocked" else "report_schema_invalid"
                raise ResponseError(code, detail=error.detail if code == "policy_blocked" else None) from None

        texts = [
            *(item.text for item in [*generated.facts, *generated.interpretations, *generated.candidates]),
            *generated.unknowns,
        ]
        if any(self.scope_tag in text for text in texts):
            raise Withheld("policy_blocked", "policy:scope_tag")
        for item in [*generated.facts, *generated.interpretations]:
            plain(item.text)
            sides = {resolve(r)["side"] for r in item.references}
            if sides != ({"old", "new"} if item.side == "both" else {item.side}):
                raise Withheld("invalid_citation")
        for text in generated.unknowns:
            plain(text)
        restored = generated.model_dump(exclude={"scopeTag"})
        for section in ("facts", "interpretations"):
            for item in restored[section]:
                item["references"] = [Ref(**r, ledger=self.token).model_dump() for r in item["references"]]
        candidates = []
        for i, (proposal, restored_proposal) in enumerate(zip(generated.candidates, restored["candidates"])):
            reason, keys = None, set()
            for b in proposal.bindings:
                ref = resolve(b)
                identity = (b.role, ref["evidenceId"])
                if identity in keys or b.role not in ref["roles"]:
                    reason = "invalid_binding"
                keys.add(identity)
                if b.side != "new" or ref["snapshotId"] != self.scope["head"]:
                    reason = "target_binding_missing"
            if not keys:
                reason = "target_binding_missing"
            text = proposal.text.strip()
            try:
                validate_report_text(text, self.disclosure, excerpts)
            except ValueError:
                text, reason = "", "policy_blocked"
            candidates.append(
                Candidate(
                    id=f"C{i + 1}",
                    text=text,
                    bindings=[{**r, "ledger": self.token} for r in restored_proposal["bindings"]],
                    adoptable=reason is None,
                    unadoptableReason=reason,
                )
            )
        return Report(**{**restored, "candidates": candidates}).model_dump()
