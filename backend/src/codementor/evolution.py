import json
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field, replace

from .protocol import FEATURES_VERSION
from .query import SYMBOL_COLUMNS, SYMBOL_JOINS
from .repository import FILE_POLICY_VERSION, disclosed_path
from .store import ALGORITHM_VERSION, key


@dataclass(frozen=True, slots=True)
class Pair:
    repo: str
    base: str
    head: str

    def id(self, kind: str, *parts) -> str:
        return key(ALGORITHM_VERSION, self.repo, self.base, self.head, kind, *parts)

    def view(self, old, new) -> dict:
        return {"repoId": self.repo, "base": self.base, "head": self.head,
                "baseCommit": old.commit, "headCommit": new.commit, "algorithmVersion": ALGORITHM_VERSION}


def _legacy_name(name: str, kind: str) -> str | None:
    # Stage 1 labels can be truncated, redacted, computed or synthesized from coordinates.
    if kind in ("module", "anonymous_callback") or name == "default" or len(name) >= 512:
        return None
    return key(name) if name.removeprefix("#").replace("$", "_").isidentifier() else None


@dataclass(frozen=True, slots=True)
class SymbolFact:
    ref: dict
    parent: str | None
    name: str | None
    role: str | None
    syntax_role: str | None
    body: str | None
    structure: str | None
    contract: str | None
    contract_conflict: bool

    @property
    def id(self) -> str:
        return self.ref["symbolId"]

    @property
    def path(self) -> str:
        return self.ref["path"]

    @property
    def kind(self) -> str:
        return self.ref["kind"]

    @property
    def package(self) -> str | None:
        return self.ref["packageId"]


@dataclass(slots=True)
class SnapshotFacts:
    id: str
    commit: str
    capabilities: dict
    resolution_fingerprint: str | None
    hints: list[tuple[str, str, int]]
    tracked: dict[str, tuple[str, str]] = field(default_factory=dict)
    indexed: dict[str, str] = field(default_factory=dict)
    symbols: dict[str, SymbolFact] = field(default_factory=dict)
    conflicted_contracts: dict[str, list[tuple[str, str, str]]] = field(default_factory=lambda: defaultdict(list))

    @classmethod
    def load(cls, db, row, *, metadata_only: bool = False):
        snapshot = row["id"]
        hints = [tuple(record) for record in db.execute(
            "SELECT old_path,new_path,similarity FROM rename_hints WHERE snapshot_id=?", (snapshot,),
        )]
        facts = cls(snapshot, row["commit_id"], {
            "schemaVersion": row["schema_version"], "featuresVersion": row["features_version"],
            "filePolicyVersion": row["file_policy_version"], "algorithmVersion": row["algorithm_version"],
            "toolchain": json.loads(row["toolchain"]) if row["toolchain"] else None,
            "environmentFingerprint": row["fingerprint"],
            "coverage": json.loads(row["coverage"]) if row["coverage"] else None,
            "renameBaseCommit": row["rename_base_commit"], "renameStatus": row["rename_status"],
            "renameHintCount": len(hints),
        }, row["resolution_fingerprint"], hints)
        for ident, program, digest, source in db.execute("""
            SELECT symbol_id, program_id, digest, source FROM contract_observations
            WHERE snapshot_id=? AND symbol_id IN (
                SELECT symbol_id FROM contract_observations WHERE snapshot_id=?
                GROUP BY symbol_id HAVING min(digest) <> max(digest)
            ) ORDER BY symbol_id, program_id
        """, (snapshot, snapshot)):
            facts.conflicted_contracts[ident].append((program, digest, source))
        facts.capabilities["contractConflictCount"] = len(facts.conflicted_contracts)
        if metadata_only:
            return facts
        facts.tracked = {name: (mode, oid) for name, mode, oid in db.execute(
            "SELECT path,mode,blob_oid FROM tracked_files WHERE snapshot_id=?", (snapshot,),
        )}
        facts.indexed = dict(db.execute("SELECT path,content_hash FROM files WHERE snapshot_id=?", (snapshot,)))
        scopes = {} if facts.current_features else {
            ident: (parent, owner) for ident, parent, owner in db.execute(
                "SELECT id,parent_id,owner_id FROM scopes WHERE snapshot_id=?", (snapshot,),
            )
        }
        for symbol in db.execute(f"""
            WITH contracts AS (
                SELECT symbol_id, min(digest) AS low, max(digest) AS high
                FROM contract_observations WHERE snapshot_id=? GROUP BY symbol_id
            )
            SELECT {SYMBOL_COLUMNS}, x.parent_id, x.name_hash, x.role, x.syntax_role, x.body_hash, x.structure_hash,
                   c.low, c.high
            {SYMBOL_JOINS}
            LEFT JOIN symbol_features x ON x.snapshot_id=s.snapshot_id AND x.symbol_id=s.id
            LEFT JOIN contracts c ON c.symbol_id=s.id
            WHERE s.snapshot_id=?
        """, (snapshot, snapshot)):
            ident, kind = symbol["id"], symbol["kind"]
            ref = {"snapshotId": snapshot, "symbolId": ident, "label": symbol["label"], "kind": kind,
                   "packageId": symbol["package_id"], "path": symbol["path"], "range": json.loads(symbol["span"]),
                   "evidenceId": symbol["declared_by"]}
            parent, name = symbol["parent_id"], symbol["name_hash"]
            if not facts.current_features:
                name = _legacy_name(symbol["name"], kind)
                scope = symbol["scope_id"]
                while scope is not None:
                    scope, owner = scopes[scope]
                    if owner is not None and owner != ident:
                        parent = owner
                        break
            facts.symbols[ident] = SymbolFact(
                ref, parent, name, symbol["role"] if facts.current_features else None,
                symbol["syntax_role"] if facts.current_features else None,
                symbol["body_hash"] if facts.current_features else None,
                symbol["structure_hash"] if facts.current_features else None,
                symbol["low"] if facts.current_features and symbol["low"] == symbol["high"] else None,
                facts.current_features and symbol["low"] != symbol["high"],
            )
        if not facts.current_features:
            _legacy_containers(facts.symbols)
        return facts

    @property
    def current_features(self) -> bool:
        return self.capabilities["featuresVersion"] == FEATURES_VERSION

    @property
    def uncovered(self) -> set[str]:
        coverage = self.capabilities["coverage"]
        return {item["path"] for item in coverage["uncoveredFiles"]} if coverage else set()


def features_reason(old: SnapshotFacts, new: SnapshotFacts) -> str | None:
    if None in (old.capabilities["featuresVersion"], new.capabilities["featuresVersion"]):
        return "missing_features"
    if not (old.current_features and new.current_features):
        return "incompatible_features"
    return None


def tracked_scope(old: SnapshotFacts, new: SnapshotFacts) -> bool:
    return old.capabilities["filePolicyVersion"] == new.capabilities["filePolicyVersion"] == FILE_POLICY_VERSION


def _groups(items, classify):
    groups = defaultdict(list)
    for item in items:
        group = classify(item)
        if group is not None:
            groups[group].append(item)
    return groups


def _legacy_containers(symbols):
    # An indexed declaration such as an interface can contain other declarations
    # without creating a Stage 1 scope. The persisted ranges recover that context.
    def span(symbol):
        value = symbol.ref["range"]
        return value["startOffset"], value["endOffset"]

    files = _groups((symbol for symbol in symbols.values() if symbol.kind != "module"), lambda symbol: symbol.path)
    for members in files.values():
        spans = _groups(members, span)
        parents = []
        for start, end in sorted(spans, key=lambda bounds: (bounds[0], -bounds[1])):
            while parents and (end > parents[-1][0] or start >= parents[-1][0]):
                parents.pop()
            group = spans[start, end]
            if parents:
                parent = parents[-1][1]
                for symbol in group:
                    symbols[symbol.id] = replace(symbol, parent=parent) if parent else replace(symbol, name=None)
            parents.append((end, group[0].id if len(group) == 1 else None))


def files_delta(pair: Pair, old: SnapshotFacts, new: SnapshotFacts):
    full = tracked_scope(old, new)
    before = old.tracked if full else {name: (None, None) for name in old.indexed if disclosed_path(name)}
    after = new.tracked if full else {name: (None, None) for name in new.indexed if disclosed_path(name)}
    old_only, new_only = before.keys() - after.keys(), after.keys() - before.keys()
    old_blobs = _groups(before, lambda path: before[path][1])
    new_blobs = _groups(after, lambda path: after[path][1])
    hints = {}
    for source, target, reverse in ((old, new, False), (new, old, True)):
        if target.capabilities["renameBaseCommit"] == source.commit:
            for a, b, score in target.hints:
                a, b = (b, a) if reverse else (a, b)
                if a in old_only and b in new_only and disclosed_path(a) and disclosed_path(b):
                    hints[a, b] = max(hints.get((a, b), 0), score)
    old_degrees, new_degrees = Counter(a for a, _ in hints), Counter(b for _, b in hints)
    renames = {
        (a, b): score for (a, b), score in hints.items()
        if old_degrees[a] == new_degrees[b] == 1
        and len(old_blobs[before[a][1]]) <= 1 and len(new_blobs[after[b][1]]) <= 1
    }
    for oid, paths in old_blobs.items():
        others = new_blobs.get(oid, [])
        if oid is not None and len(paths) == len(others) == 1:
            a, b = paths[0], others[0]
            if a in old_only and b in new_only and a not in old_degrees and b not in new_degrees:
                renames[a, b] = 100

    def ref(facts, path, inventory):
        if path is None:
            return None
        mode, oid = inventory[path]
        return {"snapshotId": facts.id, "path": path, "mode": mode, "blobOid": oid}

    def item(change, a, b, score=None, reason=None):
        return {"changeId": pair.id("file", a, b), "change": change,
                "old": ref(old, a, before), "new": ref(new, b, after), "similarity": score, "reason": reason}

    changes = [item("moved", a, b, score) for (a, b), score in renames.items()]
    for path in before.keys() & after.keys():
        if (before[path] != after[path] if full else old.indexed[path] != new.indexed[path]):
            changes.append(item("modified", path, path))
    for path in old_only - {a for a, _ in renames}:
        if not full and (path in new.uncovered or new.capabilities["coverage"] is None):
            changes.append(item("unknown", path, None, reason="insufficient_coverage"))
        else:
            changes.append(item("deleted", path, None))
    for path in new_only - {b for _, b in renames}:
        if not full and (path in old.uncovered or old.capabilities["coverage"] is None):
            changes.append(item("unknown", None, path, reason="insufficient_coverage"))
        else:
            changes.append(item("added", None, path))
    return changes, {a: b for a, b in renames}


class Alignment:
    def __init__(self, pair: Pair, old: SnapshotFacts, new: SnapshotFacts, renames: dict[str, str]):
        self.pair, self.old, self.new, self.renames = pair, old, new, renames
        self.problem = features_reason(old, new)
        self.same_inputs = (old.capabilities["environmentFingerprint"] is not None
                            and old.capabilities["environmentFingerprint"] == new.capabilities["environmentFingerprint"])
        self.by_side = ({}, {})
        pairs = {}
        pending = deque()
        candidates = (defaultdict(set), defaultdict(set))

        def connect(a: SymbolFact, b: SymbolFact, rule: str):
            pairs[a.id] = (b.id, rule)
            self.by_side[0][a.id] = self.by_side[1][b.id] = None
            pending.append((a, b))

        def suggest(a: SymbolFact, b: SymbolFact):
            candidates[0][a.id].add(b.id)
            candidates[1][b.id].add(a.id)

        equal_paths = {path for path in old.indexed.keys() & new.indexed.keys() if old.indexed[path] == new.indexed[path]}

        def location(symbol):
            span = symbol.ref["range"]
            return (symbol.path, symbol.kind, span["startOffset"], span["endOffset"])

        exact = {location(s): s for s in new.symbols.values() if s.path in equal_paths}
        for a in old.symbols.values():
            if a.path in equal_paths and (b := exact.get(location(a))) is not None:
                connect(a, b, "same_file_content")

        before_modules = {s.path: s for s in old.symbols.values() if s.kind == "module"}
        after_modules = {s.path: s for s in new.symbols.values() if s.kind == "module"}
        for path, a in before_modules.items():
            new_path = renames.get(path, path)
            b = after_modules.get(new_path)
            if b is not None and a.id not in self.by_side[0] and b.id not in self.by_side[1]:
                if a.package == b.package:
                    connect(a, b, "descriptor" if path == new_path else "file_rename")
                else:
                    suggest(a, b)

        before_children = _groups((s for s in old.symbols.values() if s.parent), lambda s: s.parent)
        after_children = _groups((s for s in new.symbols.values() if s.parent), lambda s: s.parent)
        while pending:
            parent_a, parent_b = pending.popleft()
            before = before_children[parent_a.id]
            after = after_children[parent_b.id]
            remaining = lambda items, side: [s for s in items if s.id not in self.by_side[side]]
            before, after = remaining(before, 0), remaining(after, 1)
            if not before or not after:
                continue
            same_path = parent_a.path == parent_b.path

            def descriptor(s):
                return (s.kind, s.package, s.name, s.role if not self.problem else None) if s.name else None

            blocked = set(), set()
            first, second = _groups(before, descriptor), _groups(after, descriptor)
            for signature in first.keys() & second.keys():
                aa, bb = first[signature], second[signature]
                if len(aa) == len(bb) == 1 and same_path:
                    connect(aa[0], bb[0], "legacy_descriptor" if self.problem else "descriptor")
                elif len(aa) != 1 or len(bb) != 1:
                    blocked[0].update(s.id for s in aa)
                    blocked[1].update(s.id for s in bb)

            before, after = remaining(before, 0), remaining(after, 1)

            def structure(s):
                if not s.body or not s.structure or not s.contract:
                    return None
                role = s.syntax_role if not s.name else None
                return s.kind, s.package, s.role, s.body, s.structure, s.contract, role

            first, second = _groups(before, structure), _groups(after, structure)
            for signature in first.keys() & second.keys():
                aa, bb = first[signature], second[signature]
                if len(aa) == len(bb) == 1 and aa[0].id not in blocked[0] and bb[0].id not in blocked[1]:
                    a, b = aa[0], bb[0]
                    rule = "anonymous_syntax" if not a.name else "structure" if same_path else "file_rename"
                    connect(a, b, rule)

            before, after = remaining(before, 0), remaining(after, 1)
            for signal in (lambda s: s.name, lambda s: s.body,
                           lambda s: (s.structure, s.contract) if s.structure and s.contract else None):
                def possible(s):
                    clue = signal(s)
                    return (s.kind, s.package, clue) if clue is not None else None

                first, second = _groups(before, possible), _groups(after, possible)
                for signature in first.keys() & second.keys():
                    for a in first[signature]:
                        for b in second[signature]:
                            suggest(a, b)

        self.rows = {}
        for a, (b, rule) in pairs.items():
            row = self._row(old.symbols[a], new.symbols[b], "matched", rule=rule)
            self.rows[row["changeId"]] = row
            self.by_side[0][a] = self.by_side[1][b] = row["changeId"]

        for side, (source, target, opposite_path) in enumerate((
            (old, new, renames), (new, old, {b: a for a, b in renames.items()}),
        )):
            uncovered = target.uncovered
            status_cache = {}

            def classify(symbol):
                if symbol.id in status_cache:
                    return status_cache[symbol.id]
                choices = candidates[side][symbol.id]
                path = opposite_path.get(symbol.path, symbol.path)
                if len(choices) > 1 or any(len(candidates[1 - side][other]) > 1 for other in choices):
                    status, reason = "ambiguous", "multiple_candidates"
                elif choices:
                    status, reason = "unknown", "uncertain_match"
                elif (path not in target.indexed and (path in uncovered or path in target.tracked)
                      or target.capabilities["coverage"] is None):
                    status, reason = "unknown", "insufficient_coverage"
                elif self.problem and path in target.indexed:
                    status, reason = "unknown", self.problem
                elif (symbol.parent is not None and symbol.parent not in self.by_side[side]
                      and classify(source.symbols[symbol.parent])[0] in ("unknown", "ambiguous")):
                    status, reason = "unknown", "uncertain_match"
                else:
                    status, reason = ("added" if side else "deleted"), None
                status_cache[symbol.id] = status, reason
                return status, reason

            unpaired = [symbol for symbol in source.symbols.values() if symbol.id not in self.by_side[side]]
            for symbol in unpaired:
                classify(symbol)
            for symbol in unpaired:
                status, reason = status_cache[symbol.id]
                refs = [target.symbols[ident].ref for ident in sorted(candidates[side][symbol.id])]
                a, b = (None, symbol) if side else (symbol, None)
                row = self._row(a, b, status, reason=reason, candidates=refs)
                self.rows[row["changeId"]] = row
                self.by_side[side][symbol.id] = row["changeId"]

    def _row(self, a, b, status, *, rule=None, reason=None, candidates=()):
        change_id = self.pair.id("symbol", a.id if a else None, b.id if b else None)
        row = {"changeId": change_id, "lineageKey": self.pair.id("lineage", a.id, b.id) if a and b else None,
               "old": a.ref if a else None, "new": b.ref if b else None, "matchStatus": status, "matchRule": rule,
               "changes": [] if status == "matched" else [status], "unknownDimensions": [],
               "candidates": list(candidates), "reason": reason}
        if status != "matched":
            if reason:
                row["unknownDimensions"].append({"dimension": "identity", "reason": reason})
            return row
        changes = row["changes"]
        if a.path != b.path:
            changes.append("moved")
        if a.name and b.name and a.name != b.name:
            changes.append("renamed")
        if a.contract_conflict or b.contract_conflict:
            # A unified contract can remain unknown even when identical compiler
            # inputs and all per-Program observations prove there is no delta.
            if not (self.same_inputs and rule == "same_file_content"
                    and self.old.conflicted_contracts.get(a.id) == self.new.conflicted_contracts.get(b.id)):
                self.unknown(row, "contract", "program_conflict")
        elif a.contract is None or b.contract is None:
            self.unknown(row, "contract", self.problem or "missing_features")
        elif a.contract != b.contract:
            changes.append("contract_changed")
        if a.body is not None and b.body is not None:
            if a.body != b.body:
                changes.append("body_changed")
        elif rule != "same_file_content":
            self.unknown(row, "body", self.problem or "missing_features")
        return row

    @staticmethod
    def unknown(row, dimension, reason):
        row["unknownDimensions"].append({"dimension": dimension, "reason": reason})
        if "unknown" not in row["changes"]:
            row["changes"].append("unknown")
        if row["reason"] is None:
            row["reason"] = reason

    def row(self, side, ident):
        return self.rows[self.by_side[side][ident]]

    def uncertain(self, side, ident):
        return self.row(side, ident)["matchStatus"] in ("ambiguous", "unknown")
