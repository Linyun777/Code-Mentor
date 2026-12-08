import base64
import binascii
import json
import re
from collections import defaultdict
from itertools import batched
from typing import get_args

from .errors import MentorError
from .protocol import EdgeKind, SymbolKind
from .repository import decode
from .store import Store, dump, key

ALL_KINDS = get_args(EdgeKind)
DEFAULT_KINDS = ("call", "construct", "render")
MAX_NODES = 200
MAX_EDGES = 500
MAX_OBSERVATIONS = 200
SYMBOL_COLUMNS = """
    s.id, s.name, s.label, s.kind, s.path, s.position, s.route_role, s.scope_id,
    s.declared_by, e.span, f.package_id
"""
SYMBOL_JOINS = """
    FROM symbols s JOIN files f ON f.snapshot_id=s.snapshot_id AND f.path=s.path
    JOIN evidence e ON e.snapshot_id=s.snapshot_id AND e.id=s.declared_by
"""
SYMBOL_KEY = ("s.name", "s.path", "s.position", "s.id")
DIAGNOSTIC_KEY = ("program_id", "coalesce(path, '')", "coalesce(position, -1)", "code", "id")
TEST_DIRECTORIES = frozenset({"__tests__", "tests", "test", "__mocks__"})


def _is_test_path(path: str) -> bool:
    *directories, filename = path.replace("\\", "/").lower().split("/")
    return (
        any(directory in TEST_DIRECTORIES for directory in directories)
        or ".test." in filename or ".spec." in filename
    )


def invalid(message: str = "Query parameters or cursor are invalid") -> MentorError:
    return MentorError("INVALID_QUERY", message, 422)


def missing(item: str) -> MentorError:
    return MentorError("NOT_FOUND", f"{item} was not found", 404)


def _cursor(value: str | None, context: tuple, types: tuple):
    if value is None:
        return None
    try:
        if len(value) > 16384 or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
            raise ValueError
        signature, order = json.loads(base64.b64decode(
            value + "=" * (-len(value) % 4), altchars=b"-_", validate=True,
        ))
        if not isinstance(order, list) or len(order) != len(types):
            raise ValueError
        if any(type(item) is not expected for item, expected in zip(order, types)):
            raise ValueError
        if signature != key(context, order):
            raise ValueError
    except (ValueError, TypeError, UnicodeError, binascii.Error, RecursionError):
        raise invalid() from None
    return order


def _next(context: tuple, order: list) -> str:
    return base64.urlsafe_b64encode(dump([key(context, order), order]).encode("utf-8")).decode().rstrip("=")


def _limit(limit: int):
    if type(limit) is not int or not 1 <= limit <= 200:
        raise invalid()


def _placeholders(values) -> str:
    return ",".join("?" for _ in values)


def _symbol(row):
    return {
        "id": row["id"], "label": row["label"], "kind": row["kind"], "packageId": row["package_id"],
        "path": row["path"], "declRange": json.loads(row["span"]), "declEvidenceId": row["declared_by"],
    }


def _symbol_exists(db, snapshot, symbol):
    if not db.execute("SELECT 1 FROM symbols WHERE snapshot_id=? AND id=?", (snapshot, symbol)).fetchone():
        raise missing("Symbol")


def _provenance(db, snapshot, sites):
    programs = defaultdict(list)
    if sites:
        rows = db.execute(
            f"""SELECT site_id, program_id, detail FROM observations
                WHERE snapshot_id=? AND site_id IN ({_placeholders(sites)}) ORDER BY site_id, program_id""",
            (snapshot, *sites),
        )
        for site, program, detail in rows:
            programs[site].append({"programId": program, **json.loads(detail)})
    return programs


def _unresolved_sites(db, snapshot, sources, kinds, limit, after=None, *, include_tests=True):
    cursor_clause = "AND id > ?" if after is not None else ""
    test_clause = "" if include_tests else "AND NOT is_test_path(path)"
    return db.execute(
        f"""SELECT * FROM sites WHERE snapshot_id=? AND source_id IN ({_placeholders(sources)})
            AND kind IN ({_placeholders(kinds)}) AND (conflict OR resolution <> 'static_declaration')
            {cursor_clause} {test_clause} ORDER BY id LIMIT ?""",
        (snapshot, *sources, *kinds, *((after,) if after is not None else ()), limit),
    ).fetchall()


def _observations(db, snapshot, rows):
    programs = _provenance(db, snapshot, [row["id"] for row in rows])
    observations = []
    for row in rows:
        interpretations = programs[row["id"]]
        first = interpretations[0]
        conflict = row["conflict"]
        candidates = {
            ident for item in interpretations for ident in [item["targetId"], *item["candidateSymbolIds"]] if ident
        }
        observations.append({
            "siteId": row["id"], "sourceSymbolId": row["source_id"], "kind": row["kind"],
            "siteEvidenceId": row["evidence_id"], "resolution": "unknown" if conflict else first["resolution"],
            "reason": "conflict" if conflict else first["reason"],
            "externalPackage": None if conflict else first["externalPackage"],
            "declarationLabel": None if conflict else first["declarationLabel"],
            "candidateSymbolIds": sorted(candidates), "programObservations": interpretations,
        })
    return observations


class Queries:
    def __init__(self, store: Store):
        self.store = store

    @staticmethod
    def _published(db, snapshot: str, repo: str | None = None):
        row = db.execute(
            "SELECT * FROM snapshots WHERE id=? AND state='published'", (snapshot,),
        ).fetchone()
        if row is None or (repo is not None and row["repo_id"] != repo):
            raise missing("Snapshot")
        return row

    def repos(self):
        with self.store.connect() as db:
            rows = db.execute("SELECT id, name, current_snapshot FROM repos ORDER BY name, id")
            return {"items": [
                {"repoId": repo, "name": name, "currentSnapshotId": snapshot} for repo, name, snapshot in rows
            ]}

    def status(self, repo: str):
        with self.store.connect() as db:
            row = db.execute(
                """SELECT p.current_snapshot, s.commit_id, s.coverage, r.id, r.state, r.error_code
                   FROM repos p LEFT JOIN snapshots s ON s.id=p.current_snapshot AND s.state='published'
                   LEFT JOIN runs r ON r.seq=(SELECT seq FROM runs WHERE repo_id=p.id ORDER BY seq DESC LIMIT 1)
                   WHERE p.id=?""",
                (repo,),
            ).fetchone()
            if row is None:
                raise missing("Repository")
            return {
                "repoId": repo, "currentSnapshotId": row["current_snapshot"], "commit": row["commit_id"],
                "coverage": json.loads(row["coverage"]) if row["coverage"] else None,
                "lastRun": (
                    {"id": row["id"], "state": row["state"], "errorCode": row["error_code"]} if row["id"] else None
                ),
            }

    def import_status(self, run_id: str):
        with self.store.connect() as db:
            row = db.execute(
                """SELECT repo_id, state, phase, programs_planned, programs_completed,
                          snapshot_id, error_code, error_message, error_details
                   FROM runs WHERE id=?""",
                (run_id,),
            ).fetchone()
        if row is None:
            raise missing("Import run")
        state = row["state"]
        error = None
        if state == "failed":
            error = {
                "code": row["error_code"], "message": row["error_message"],
                "details": json.loads(row["error_details"]) if row["error_details"] else None,
            }
        return {
            "runId": run_id, "repoId": row["repo_id"], "state": state,
            "phase": row["phase"] if state == "running" else "done",
            "programsPlanned": row["programs_planned"], "programsCompleted": row["programs_completed"],
            "snapshotId": row["snapshot_id"], "error": error,
        }

    def snapshot(self, snapshot: str):
        with self.store.connect() as db:
            row = self._published(db, snapshot)
            packages = db.execute("SELECT id, path FROM packages WHERE snapshot_id=? ORDER BY id, path", (snapshot,))
            programs = db.execute(
                "SELECT id, file_count FROM programs WHERE snapshot_id=? ORDER BY id", (snapshot,),
            )
            return {
                "snapshotId": snapshot, "commit": row["commit_id"], "environmentFingerprint": row["fingerprint"],
                "packages": [{"packageId": item, "path": path} for item, path in packages],
                "programs": [{"programId": item, "fileCount": count} for item, count in programs],
                "coverage": json.loads(row["coverage"]),
                "diagnostics": self._diagnostics(db, snapshot, 50, None),
            }

    def diagnostics(self, snapshot: str, limit: int = 50, cursor: str | None = None):
        with self.store.connect() as db:
            self._published(db, snapshot)
            return {"snapshotId": snapshot, **self._diagnostics(db, snapshot, limit, cursor)}

    @staticmethod
    def _diagnostics(db, snapshot: str, limit: int, cursor: str | None):
        _limit(limit)
        context = ("diagnostics", snapshot)
        order = _cursor(cursor, context, (str, str, int, str, str))
        keys = ", ".join(DIAGNOSTIC_KEY)
        clause = f" AND ({keys}) > (?, ?, ?, ?, ?)" if order is not None else ""
        rows = db.execute(
            f"""SELECT body, {keys} FROM diagnostics WHERE snapshot_id=? {clause}
                ORDER BY {keys} LIMIT ?""",
            (snapshot, *(order or []), limit + 1),
        ).fetchall()
        return {
            "items": [json.loads(row[0]) for row in rows[:limit]],
            "nextCursor": _next(context, list(rows[limit - 1][1:])) if len(rows) > limit else None,
        }

    def symbols(
        self, snapshot: str, q: str = "", package: str | None = None, kind: str | None = None,
        limit: int = 50, cursor: str | None = None, *, ignore_case: bool = False, include_tests: bool = True,
        repo: str | None = None,
    ):
        _limit(limit)
        if (kind is not None and kind not in get_args(SymbolKind)) or len(q) > 512 or (package and len(package) > 512):
            raise invalid()
        if ignore_case:
            q = q.casefold()
        context = ("symbols-ignore-case" if ignore_case else "symbols", snapshot, q, package, kind)
        if not include_tests:
            context += ("exclude-tests",)
        order = _cursor(cursor, context, (str, str, int, str))
        terms = ["s.snapshot_id=?"]
        parameters = [snapshot]
        if q:
            name = "casefold(s.name)" if ignore_case else "s.name"
            terms.append(f"instr({name}, ?) > 0")
            parameters.append(q)
        if package is not None:
            terms.append("f.package_id=?")
            parameters.append(package)
        if kind is not None:
            terms.append("s.kind=?")
            parameters.append(kind)
        else:
            terms.append("s.kind <> 'anonymous_callback'")
        keys = ", ".join(SYMBOL_KEY)
        if order is not None:
            terms.append(f"({keys}) > (?, ?, ?, ?)")
            parameters.extend(order)
        with self.store.connect() as db:
            self._published(db, snapshot, repo)
            if ignore_case:
                db.create_function("casefold", 1, str.casefold, deterministic=True)
            if not include_tests:
                db.create_function("is_test_path", 1, _is_test_path, deterministic=True)
                terms.append("NOT is_test_path(s.path)")
            rows = db.execute(
                f"""SELECT {SYMBOL_COLUMNS} {SYMBOL_JOINS} WHERE {" AND ".join(terms)}
                    ORDER BY {keys} LIMIT ?""",
                (*parameters, limit + 1),
            ).fetchall()
        last = rows[limit - 1] if len(rows) > limit else None
        return {
            "snapshotId": snapshot, "items": [{**_symbol(row), "name": row["name"]} for row in rows[:limit]],
            "nextCursor": _next(context, [last["name"], last["path"], last["position"], last["id"]]) if last else None,
        }

    def observations(
        self, snapshot: str, symbol: str, *, kinds=ALL_KINDS, limit: int = 50, cursor: str | None = None,
    ):
        _limit(limit)
        kinds = tuple(sorted(set(kinds)))
        if not kinds or any(kind not in ALL_KINDS for kind in kinds):
            raise invalid()
        with self.store.connect() as db:
            self._published(db, snapshot)
            _symbol_exists(db, snapshot, symbol)
            context = ("observations", snapshot, symbol, kinds)
            order = _cursor(cursor, context, (str,))
            rows = _unresolved_sites(db, snapshot, (symbol,), kinds, limit + 1, order[0] if order else None)
            more = len(rows) > limit
            rows = rows[:limit]
            items = _observations(db, snapshot, rows)
            ids = sorted({ident for item in items for ident in item["candidateSymbolIds"]})
            referenced = []
            for batch in batched(ids, 500):
                references = db.execute(
                    f"""SELECT {SYMBOL_COLUMNS} {SYMBOL_JOINS}
                        WHERE s.snapshot_id=? AND s.id IN ({_placeholders(batch)}) ORDER BY s.id""",
                    (snapshot, *batch),
                )
                referenced.extend(_symbol(row) for row in references)
        return {
            "snapshotId": snapshot, "symbolId": symbol, "referencedSymbols": referenced,
            "items": [
                {**item, "sitePath": row["path"], "siteLine": row["line"]}
                for item, row in zip(items, rows, strict=True)
            ],
            "nextCursor": _next(context, [rows[-1]["id"]]) if more else None,
        }

    def evidence(self, snapshot: str, evidence_id: str):
        with self.store.connect() as db:
            self._published(db, snapshot)
            row = db.execute(
                """SELECT e.path, e.span, f.content_hash, b.body
                   FROM evidence e JOIN files f ON f.snapshot_id=e.snapshot_id AND f.path=e.path
                   LEFT JOIN blobs b ON b.hash=e.blob_hash WHERE e.snapshot_id=? AND e.id=?""",
                (snapshot, evidence_id),
            ).fetchone()
            if row is None:
                raise missing("Evidence")
            location = {"snapshotId": snapshot, "path": row["path"], "range": json.loads(row["span"])}
            if row["body"] is None:
                raise MentorError("EVIDENCE_UNAVAILABLE", "Source text is unavailable under the content policy",
                                  **location)
            return {**location, "contentHash": row["content_hash"], "text": decode(row["body"]), "encoding": "UTF-8"}

    def graph(
        self, snapshot: str, root: str, *, direction: str = "both", depth: int = 1,
        kinds=DEFAULT_KINDS, cross_package: bool = False, include_unresolved: bool = False,
        include_tests: bool = True, repo: str | None = None,
    ):
        kinds = tuple(dict.fromkeys(kinds))
        if (
            direction not in {"in", "out", "both"} or type(depth) is not int or not 1 <= depth <= 3
            or not kinds or any(kind not in ALL_KINDS for kind in kinds)
        ):
            raise invalid()
        with self.store.connect() as db:
            self._published(db, snapshot, repo)
            _symbol_exists(db, snapshot, root)
            graph = GraphQuery(db, snapshot, kinds, cross_package, include_tests=include_tests)
            return graph.run(root, direction, depth, include_unresolved)


class GraphQuery:
    def __init__(self, db, snapshot, kinds, cross_package, *, include_tests):
        self.db = db
        self.snapshot = snapshot
        self.kinds = kinds
        self.cross_package = cross_package
        self.include_tests = include_tests
        self.requirements = f"""g.snapshot_id=? AND g.kind IN ({_placeholders(kinds)})
                                AND g.conflict=0 AND g.resolution='static_declaration'"""
        self.source = "sites g"
        if cross_package or not include_tests:
            self.source += " JOIN symbols hit ON hit.snapshot_id=g.snapshot_id AND hit.id=g.target_id"
        if cross_package:
            self.source += """
                JOIN files a ON a.snapshot_id=g.snapshot_id AND a.path=g.path
                JOIN files b ON b.snapshot_id=g.snapshot_id AND b.path=hit.path
            """
            self.requirements += " AND a.package_id <> b.package_id"
        if not include_tests:
            db.create_function("is_test_path", 1, _is_test_path, deterministic=True)
            # Ingest records the caller's declaration path as the site path.
            self.requirements += " AND NOT is_test_path(g.path) AND NOT is_test_path(hit.path)"

    def _incident(self, frontier, direction):
        terms = []
        values = []
        for column, mode in (("source_id", "out"), ("target_id", "in")):
            if direction in (mode, "both"):
                terms.append(f"g.{column} IN ({_placeholders(frontier)})")
                values.extend(frontier)
        return self.db.execute(
            f"""SELECT g.* FROM {self.source} WHERE {self.requirements} AND ({" OR ".join(terms)})
                ORDER BY g.id""",
            (self.snapshot, *self.kinds, *values),
        )

    def _degrees(self, ids, column):
        return dict(self.db.execute(
            f"""SELECT g.{column}, count(*) FROM {self.source} WHERE {self.requirements}
                AND g.{column} IN ({_placeholders(ids)}) GROUP BY g.{column}""",
            (self.snapshot, *self.kinds, *ids),
        ).fetchall())

    def _nodes(self, ids):
        incoming = self._degrees(ids, "target_id")
        outgoing = self._degrees(ids, "source_id")
        rows = self.db.execute(
            f"SELECT {SYMBOL_COLUMNS} {SYMBOL_JOINS} WHERE s.snapshot_id=? AND s.id IN ({_placeholders(ids)})",
            (self.snapshot, *ids),
        ).fetchall()
        containers = self.db.execute(
            f"""WITH RECURSIVE ancestors(symbol, scope, distance) AS (
                  SELECT id, scope_id, 0 FROM symbols WHERE snapshot_id=? AND id IN ({_placeholders(ids)})
                  UNION ALL
                  SELECT a.symbol, s.parent_id, a.distance+1 FROM ancestors a
                  JOIN scopes s ON s.snapshot_id=? AND s.id=a.scope WHERE s.parent_id IS NOT NULL
                ) SELECT a.symbol, owner.label FROM ancestors a
                  JOIN scopes s ON s.snapshot_id=? AND s.id=a.scope AND s.owner_id <> a.symbol
                  JOIN symbols owner ON owner.snapshot_id=s.snapshot_id AND owner.id=s.owner_id
                  WHERE owner.kind <> 'module' ORDER BY a.distance""",
            (self.snapshot, *ids, self.snapshot, self.snapshot),
        )
        labels = {}
        for symbol, label in containers:
            labels.setdefault(symbol, label)
        nodes = {}
        for row in rows:
            symbol = row["id"]
            nodes[symbol] = {
                **_symbol(row), "routeRole": row["route_role"], "inDegree": incoming.get(symbol, 0),
                "outDegree": outgoing.get(symbol, 0), "containerName": labels.get(symbol),
            }
        return [nodes[symbol] for symbol in ids]

    def _unresolved(self, ids):
        rows = _unresolved_sites(
            self.db, self.snapshot, ids, self.kinds, MAX_OBSERVATIONS + 1, include_tests=self.include_tests,
        )
        observations = _observations(self.db, self.snapshot, rows[:MAX_OBSERVATIONS])
        return observations, len(rows) > MAX_OBSERVATIONS

    def run(self, root: str, direction: str, depth: int, include_unresolved: bool):
        nodes = [root]
        visited = {root}
        frontier = [root]
        found = {}
        reasons = set()
        for _ in range(depth):
            next_level = set()
            for edge in self._incident(frontier, direction):
                if edge["id"] in found:
                    continue
                if len(found) == MAX_EDGES:
                    reasons.add("edge_limit")
                    break
                neighbors = {edge["source_id"], edge["target_id"]} - visited
                if len(visited) + len(neighbors) > MAX_NODES:
                    reasons.add("node_limit")
                    continue
                next_level.update(neighbors)
                visited.update(neighbors)
                found[edge["id"]] = edge
            frontier = sorted(next_level)
            nodes.extend(frontier)
            if not frontier or "edge_limit" in reasons:
                break

        programs = _provenance(self.db, self.snapshot, found)
        edges = [{
            "id": edge["id"], "source": edge["source_id"], "target": edge["target_id"], "kind": edge["kind"],
            "resolution": edge["resolution"], "siteEvidenceId": edge["evidence_id"], "sitePath": edge["path"],
            "siteLine": edge["line"], "programIds": [entry["programId"] for entry in programs[edge["id"]]],
        } for edge in found.values()]
        observations = []
        if include_unresolved and not self.cross_package:
            observations, overflow = self._unresolved(nodes)
            if overflow:
                reasons.add("observation_limit")
        return {
            "snapshotId": self.snapshot, "nodes": self._nodes(nodes), "edges": edges, "observations": observations,
            "truncated": bool(reasons), "truncationReasons": sorted(reasons),
        }
