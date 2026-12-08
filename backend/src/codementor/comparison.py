from collections import Counter, OrderedDict
from concurrent.futures import Future
from itertools import islice
from threading import Lock
from typing import get_args

from . import comparison_views as views
from .errors import MentorError
from .evolution import Alignment, Pair, SnapshotFacts, features_reason, files_delta, tracked_scope
from .evolution_graph import GraphDelta
from .query import DEFAULT_KINDS, _cursor, _limit, _next, invalid, missing
from .resources import graph_memory_high
from .store import ALGORITHM_VERSION, Store

CHANGES = {
    "files": get_args(views.FileChange), "symbols": get_args(views.SymbolChange),
    "edges": get_args(views.EdgeChange), "observations": get_args(views.ObservationChange),
}
CACHE_SIZE = 2


def impact_roots(group, row):
    if group == "symbol":
        if (row["matchStatus"] in ("ambiguous", "unknown")
                or not set(row["changes"]).difference(("unknown", "unchanged"))):
            return None
        refs = tuple(row[side] for side in ("old", "new"))
    else:
        if row["change"] in ("unchanged", "uncertain") or row["kind"] not in DEFAULT_KINDS:
            return None
        refs = tuple(row[side]["target"] if row[side] else None for side in ("old", "new"))
    return tuple(ref["symbolId"] if ref else None for ref in refs)


def _counts(rows, choices, field="change"):
    labels = Counter()
    total = 0
    for item in rows:
        tags = item[field] if field == "changes" else (item[field],)
        labels.update(tags)
        total += "unchanged" not in tags
    return {"total": total, "byChange": {tag: labels[tag] for tag in choices}}


def _page(rows, limit, cursor, context, order="changeId"):
    after = _cursor(cursor, context, (str,))
    last = after[0] if after else None
    ordered = sorted(rows, key=lambda row: row[order])
    if last is not None and not any(row[order] == last for row in ordered):
        raise invalid()
    found = list(islice((row for row in ordered if last is None or row[order] > last), limit + 1))
    return {"items": found[:limit], "nextCursor": _next(context, [found[limit - 1][order]]) if len(found) > limit else None}


def _snapshot_rows(db, pair: Pair):
    rows = {row["id"]: row for row in db.execute("""
        SELECT * FROM snapshots WHERE repo_id=? AND state='published' AND id IN (?, ?)
    """, (pair.repo, pair.base, pair.head))}
    if pair.base not in rows or pair.head not in rows:
        raise missing("Snapshot")
    return rows


class Comparison:
    def __init__(self, db, pair: Pair, rows):
        same = pair.base == pair.head
        old = SnapshotFacts.load(db, rows[pair.base], metadata_only=same)
        new = old if same else SnapshotFacts.load(db, rows[pair.head])
        self.view = pair.view(old, new)
        if same:
            files, symbols, edges, observations, sites = [], {}, {}, {}, {}
            self.graph = None
        else:
            files, renames = files_delta(pair, old, new)
            alignment = Alignment(pair, old, new, renames)
            self.graph = GraphDelta(db, alignment)
            symbols, edges, observations, sites = alignment.rows, self.graph.edges, self.graph.observations, self.graph.sites

        self.rows = {"files": {item["changeId"]: item for item in files}, "symbols": symbols,
                     "edges": edges, "observations": observations}
        buckets = {group: _counts(rows.values(), CHANGES[group], "changes" if group == "symbols" else "change")
                   for group, rows in self.rows.items()}
        warnings = []
        problem = features_reason(old, new)
        full = tracked_scope(old, new)
        if problem:
            warnings.append(problem)
        if not full:
            warnings.append("indexed_files_only")
        if old.capabilities["toolchain"] != new.capabilities["toolchain"]:
            warnings.append("toolchain_changed")
        if old.resolution_fingerprint != new.resolution_fingerprint:
            warnings.append("resolution_inputs_changed")
        if _coverage_scope(old) != _coverage_scope(new):
            warnings.append("coverage_changed")
        if any(target.capabilities["renameStatus"] == "hintsUnavailable"
               and target.capabilities["renameBaseCommit"] == source.commit for source, target in ((old, new), (new, old))):
            warnings.append("rename_hints_unavailable")
        self.summary = {**self.view, "summary": {
            **buckets, "sites": _counts((row for group in sites.values() for row in group), CHANGES["edges"], "siteStatus"),
            "unknown": buckets["symbols"]["byChange"]["unknown"], "ambiguous": buckets["symbols"]["byChange"]["ambiguous"],
            "fileScope": "tracked_files" if full else "indexed_files", "featuresComparable": problem is None,
            "base": old.capabilities, "head": new.capabilities, "warnings": warnings,
        }}

    def impact(self, change_id: str, depth: int):
        symbol = self.rows["symbols"].get(change_id)
        edge = self.rows["edges"].get(change_id)
        if symbol:
            roots = impact_roots("symbol", symbol)
            if roots is None:
                raise invalid("Choose a determined symbol change to trace callers")
        elif edge:
            roots = impact_roots("edge", edge)
            if roots is None:
                raise invalid("Choose a changed, determined call, construct, or render edge")
        elif change_id in self.rows["files"] or change_id in self.rows["observations"]:
            raise invalid("Choose a symbol or edge change to trace callers")
        else:
            raise missing("Change")
        return {**self.view, **self.graph.impact(roots, depth)}


def _coverage_scope(facts):
    coverage = facts.capabilities["coverage"]
    if coverage is None:
        return None
    return tuple(program["programId"] for program in coverage["programs"]), coverage["fileCoverage"], facts.uncovered


def _matches(row, kind, q, package, ignore_case):
    values = [ref for side in ("old", "new") if (ref := row[side]) is not None]
    if kind == "edges":
        values = [endpoint for ref in values for endpoint in (ref["source"], ref["target"])]
    if package is not None and not any(ref["packageId"] == package for ref in values):
        return False
    name = "path" if kind == "files" else "label"
    return not q or any(q in (ref[name].casefold() if ignore_case else ref[name]) for ref in values)


class Comparisons:
    def __init__(self, store: Store):
        self.store = store
        self._lock = Lock()
        self._cached = OrderedDict()
        self._pending = {}

    def get(self, pair: Pair):
        cache_key = ALGORITHM_VERSION, pair
        with self._lock:
            if (result := self._cached.get(cache_key)) is not None:
                self._cached.move_to_end(cache_key)
                return result
            pending = self._pending.get(cache_key)
            if pending is None:
                mine = self._pending[cache_key] = Future()
        if pending is not None:
            return pending.result()
        try:
            with self.store.heavy():
                with self.store.connect() as db:
                    rows = _snapshot_rows(db, pair)
                    if graph_memory_high():
                        raise MentorError("RESOURCE_BUSY", "Current memory limits further graph work. Retry this operation", 429)
                    with self._lock:
                        if len(self._cached) == CACHE_SIZE:
                            self._cached.popitem(last=False)
                    result = Comparison(db, pair, rows)
                with self._lock:
                    self._cached[cache_key] = result
                    mine.set_result(result)
                    del self._pending[cache_key]
        except Exception as cause:
            error = cause if isinstance(cause, MentorError) else MentorError(
                "COMPARISON_FAILED", "The saved snapshots could not be compared. Retry this operation", 503,
            )
            with self._lock:
                mine.set_exception(error)
                del self._pending[cache_key]
            raise error from None
        return result

    def history(self, repo: str, *, limit: int = 50, cursor: str | None = None):
        _limit(limit)
        context = ("history", repo)
        after = _cursor(cursor, context, (int,))
        if after and not 1 <= after[0] < 2**63:
            raise invalid()
        with self.store.connect() as db:
            db.execute("BEGIN")
            repository = db.execute("SELECT current_snapshot FROM repos WHERE id=?", (repo,)).fetchone()
            if repository is None:
                raise missing("Repository")
            if after and not db.execute("""
                SELECT 1 FROM runs r JOIN snapshots s ON s.run_id=r.id
                WHERE r.seq=? AND s.repo_id=? AND s.state='published'
            """, (after[0], repo)).fetchone():
                raise invalid()
            rows = db.execute("""
                SELECT s.id, s.commit_id, s.fingerprint, s.features_version, r.seq
                FROM runs r JOIN snapshots s ON s.run_id=r.id
                WHERE r.repo_id=? AND s.state='published' AND (? IS NULL OR r.seq < ?)
                ORDER BY r.seq DESC LIMIT ?
            """, (repo, after[0] if after else None, after[0] if after else None, limit + 1)).fetchall()
        return {"repoId": repo, "items": [
            {"snapshotId": sid, "commit": commit, "environmentFingerprint": fingerprint,
             "featuresVersion": features, "current": sid == repository[0], "seq": seq}
            for sid, commit, fingerprint, features, seq in rows[:limit]
        ], "nextCursor": _next(context, [rows[limit - 1]["seq"]]) if len(rows) > limit else None}

    def summary(self, repo: str, base: str, head: str):
        return self.get(Pair(repo, base, head)).summary

    def page(self, repo: str, base: str, head: str, kind: str, *, change: str | None = None, q: str = "",
             package_id: str | None = None, ignore_case: bool = False, symbol_change_id: str | None = None,
             limit: int = 50, cursor: str | None = None):
        _limit(limit)
        if (kind not in CHANGES or (change is not None and change not in CHANGES[kind])
                or (kind != "observations" and symbol_change_id is not None)
                or (kind == "observations" and (q or ignore_case))
                or (kind not in ("symbols", "edges") and package_id is not None)):
            raise invalid()
        context = ("comparison", repo, base, head, ALGORITHM_VERSION, kind, change, q, package_id, ignore_case, symbol_change_id)
        comparison = self.get(Pair(repo, base, head))
        if ignore_case:
            q = q.casefold()
        rows = comparison.rows[kind].values()
        if kind == "symbols":
            rows = (row for row in rows if change in row["changes"]) if change is not None else (
                row for row in rows if "unchanged" not in row["changes"]
            )
        else:
            rows = (row for row in rows if row["change"] == change) if change is not None else (
                row for row in rows if row["change"] != "unchanged"
            )
        if kind == "observations":
            if symbol_change_id is not None:
                rows = (row for row in rows if row["symbolChangeId"] == symbol_change_id)
        elif q or package_id is not None:
            rows = (row for row in rows if _matches(row, kind, q, package_id, ignore_case))
        return {**comparison.view, **_page(rows, limit, cursor, context)}

    def sites(self, repo: str, base: str, head: str, change_id: str, *, limit: int = 50, cursor: str | None = None):
        _limit(limit)
        comparison = self.get(Pair(repo, base, head))
        if comparison.graph is None:
            rows = ()
        else:
            rows = comparison.graph.sites.get(change_id)
            if rows is None:
                raise missing("Edge change")
        context = ("comparison", repo, base, head, ALGORITHM_VERSION, "sites", change_id)
        return {**comparison.view, "changeId": change_id, **_page(rows, limit, cursor, context, order="id")}

    def impact(self, repo: str, base: str, head: str, change_id: str, *, depth: int = 2):
        if type(depth) is not int or not 1 <= depth <= 3 or not change_id:
            raise invalid()
        return self.get(Pair(repo, base, head)).impact(change_id, depth)
