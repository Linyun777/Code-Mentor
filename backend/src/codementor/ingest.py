import hashlib
import json
from collections import Counter
from pathlib import Path

from .analyzer import _bad_protocol
from .errors import MentorError
from .protocol import Diagnostic, Input, PlanSuccess, Range, Success
from .repository import FILE_POLICY_VERSION, Repo, RepoReader, SourceRanges, decode, is_business, secret_rule
from .store import ALGORITHM_VERSION, Store, dump, key


def _changed() -> MentorError:
    return MentorError("INPUT_CHANGED", "Compiler inputs changed or differ from the committed tree")


def _unique(items, identify):
    indexed = {}
    for item in items:
        item_id = identify(item)
        if item_id in indexed:
            raise _bad_protocol()
        indexed[item_id] = item
    return indexed


def _checkpointed(items, checkpoint):
    for index, item in enumerate(items):
        if index % 256 == 0:
            checkpoint()
        yield item


class Manifest:
    def __init__(self, repo: Repo, checkpoint):
        self.repo = repo
        self.checkpoint = checkpoint
        self.entries: dict[tuple[str, str], Input] = {}
        self.canonical: dict[tuple[str, str], str | tuple[str, ...]] = {}
        self.tools = None

    def merge(self, reply: Success | PlanSuccess):
        if self.tools is not None and self.tools != reply.toolVersions:
            raise _changed()
        self.tools = reply.toolVersions
        unique = _unique(_checkpointed(reply.inputs, self.checkpoint), lambda item: (item.path, item.kind))
        for identity, item in _checkpointed(unique.items(), self.checkpoint):
            previous = self.entries.setdefault(identity, item)
            if previous != item:
                raise _changed()
            if item.kind == "read" and item.path in self.repo.tree and item.resolvedPath != item.path:
                raise _changed()
            if item.exists and (item.contentHash is not None or item.members is not None):
                kind = "entries" if item.members is not None else item.kind
                observed = tuple(item.members) if item.members is not None else item.contentHash
                canonical = (item.resolvedPath, kind)
                if self.canonical.setdefault(canonical, observed) != observed:
                    raise _changed()
        # File existence, reads, and directory enumerations may be requested through different APIs.
        for (path, kind), item in _checkpointed(unique.items(), self.checkpoint):
            parent_kind = {"read": "file", "entries": "directory"}.get(kind)
            own = self.entries.get((path, parent_kind)) if parent_kind else None
            derived_kind = {"file": "read", "directory": "entries"}.get(kind)
            derived = self.entries.get((path, derived_kind)) if derived_kind else None
            for pair in (own, derived):
                if pair is not None and (item.exists, item.resolvedPath) != (pair.exists, pair.resolvedPath):
                    raise _changed()

    def verify(self, lib: Path):
        reader = RepoReader(self.repo.root)
        checked: set[tuple[str, str]] = set()
        for item in _checkpointed(self.entries.values(), self.checkpoint):
            if item.kind == "tool":
                try:
                    file = lib / item.path
                    if file.is_symlink() or hashlib.sha256(file.read_bytes()).hexdigest() != item.contentHash:
                        raise _changed()
                except OSError:
                    raise _changed() from None
                continue
            try:
                located = reader.lookup(item.path)
            except MentorError:
                raise _changed() from None
            kind = "d" if item.kind in ("entries", "directory") else "f"
            resolved = located[0] if located is not None and located[1] == kind else None
            if resolved != item.resolvedPath or (resolved is not None) != item.exists:
                raise _changed()
            identity = (resolved, item.kind)
            if resolved is None or identity in checked:
                continue
            if item.kind == "read":
                raw = reader.read(resolved)
                tracked = self.repo.tree.get(resolved)
                if hashlib.sha256(raw).hexdigest() != item.contentHash or (tracked and not tracked.matches(raw)):
                    raise _changed()
            elif item.kind == "entries" and reader.listing(resolved) != item.members:
                raise _changed()
            checked.add(identity)

    def fingerprint(self, plan: PlanSuccess, artifact: str):
        return key(
            plan.schemaVersion, plan.featuresVersion, plan.policyVersion, FILE_POLICY_VERSION, ALGORITHM_VERSION,
            self.tools.model_dump(), artifact, plan.programs,
            [package.model_dump() for package in plan.packages],
            [self.entries[entry].model_dump() for entry in _checkpointed(sorted(self.entries), self.checkpoint)],
        )

    def resolution_fingerprint(self, artifact: str):
        dependencies = [
            (item.path, item.resolvedPath, item.contentHash)
            for entry in _checkpointed(sorted(self.entries), self.checkpoint)
            if (item := self.entries[entry]).exists and item.kind in ("read", "tool")
            and (item.path not in self.repo.tree or item.path.endswith((".json", ".jsonc", ".yaml", ".yml", ".d.ts")))
        ]
        locks = [(path, blob.oid) for path, blob in sorted(self.repo.tree.items())
                 if path in ("pnpm-lock.yaml", "yarn.lock", "package-lock.json", "bun.lock", "bun.lockb")]
        return key(artifact, self.tools.model_dump(), dependencies, locks)


def _contained(child: Range, parent: Range) -> bool:
    return parent.startOffset <= child.startOffset <= child.endOffset <= parent.endOffset


def validate_plan(plan: PlanSuccess, repo: Repo):
    if not plan.programs or plan.programs != sorted(set(plan.programs)):
        raise _bad_protocol()
    _unique(plan.packages, lambda item: item.packageId)
    _unique(plan.packages, lambda item: item.path)
    captured = {entry.path for entry in plan.inputs if entry.kind == "read" and entry.exists}
    if (
        any(program not in repo.tree or program not in captured for program in plan.programs)
        or any(
            (str(Path(package.path) / "package.json") not in repo.tree
             or str(Path(package.path) / "package.json") not in captured
             or secret_rule(package.packageId))
            for package in plan.packages
        )
        or plan.diagnostics
    ):
        raise _bad_protocol()


class Stager:
    def __init__(self, store: Store, snapshot: str, repo: Repo, plan: PlanSuccess, checkpoint):
        self.store, self.snapshot, self.repo = store, snapshot, repo
        self.plan = plan
        self.checkpoint = checkpoint
        self.tree = {file for file in repo.tree if is_business(file)}
        self.ranges: dict[str, SourceRanges] = {}
        self.files = {}
        self.rules: dict[str, str | None] = {}
        self.symbols = {}
        self.scopes = {}
        self.symbol_syntax = {}
        self.site_syntax = {}
        self.evidence_ids: dict[tuple[str, int, int], str] = {}
        self.packages = {package.path: package.packageId for package in plan.packages}

    def _capture_files(self, result: Success, manifest: Manifest):
        reader = RepoReader(self.repo.root)
        for file in _checkpointed(result.files, self.checkpoint):
            name = file.path
            package = next(
                (self.packages[folder.as_posix()] for folder in Path(name).parents
                 if folder.as_posix() in self.packages), None,
            )
            observation = manifest.entries.get((name, "read"))
            if (
                name not in self.tree or observation is None or observation.contentHash != file.contentHash
                or file.packageId != package or file.kind != name.rsplit(".", 1)[-1]
            ):
                raise _bad_protocol()
            if name in self.files:
                if self.files[name] != file:
                    raise _bad_protocol()
                continue
            observed = reader.lookup(name)
            if observed != (name, "f"):
                raise _changed()
            raw = reader.read(name)
            if hashlib.sha256(raw).hexdigest() != file.contentHash or not self.repo.tree[name].matches(raw):
                raise _changed()
            text = decode(raw)
            rule = secret_rule(text)
            self.rules[name] = rule
            self.ranges[name] = SourceRanges(text)
            self.files[name] = file
            yield file, raw if not rule else None

    def add(self, program: Success, manifest: Manifest):
        check = self.checkpoint
        files = _unique(_checkpointed(program.files, check), lambda file: file.path)
        scopes = _unique(_checkpointed(program.scopes, check), lambda scope: scope.scopeId)
        symbols = _unique(_checkpointed(program.symbols, check), lambda symbol: symbol.symbolId)
        new_sources = list(self._capture_files(program, manifest))
        evidence = {}

        def span_for(file: str, span: Range) -> str:
            if file not in files or not self.ranges[file].valid(span):
                raise _bad_protocol()
            location = (file, span.startOffset, span.endOffset)
            evidence_id = self.evidence_ids.get(location)
            if evidence_id is None:
                evidence_id = key(*location)
                self.evidence_ids[location] = evidence_id
                rule = self.rules[file]
                evidence[evidence_id] = (
                    self.snapshot, evidence_id, file, None if rule else files[file].contentHash,
                    rule, dump(span.model_dump()),
                )
            return evidence_id

        module_scopes = {}
        new_scopes = []
        for scope in _checkpointed(scopes.values(), check):
            if scope.file not in files or not self.ranges[scope.file].valid(scope.range):
                raise _bad_protocol()
            if scope.parentScopeId is not None:
                parent = scopes.get(scope.parentScopeId)
                if parent is None or parent.file != scope.file or not _contained(scope.range, parent.range):
                    raise _bad_protocol()
            else:
                previous = module_scopes.setdefault(scope.file, scope.scopeId)
                if previous != scope.scopeId or scope.range.startOffset or scope.range.endOffset != self.ranges[scope.file].length:
                    raise _bad_protocol()
            if scope.ownerSymbolId is not None:
                owner = symbols.get(scope.ownerSymbolId)
                if owner is None or owner.file != scope.file:
                    raise _bad_protocol()
            previous = self.scopes.get(scope.scopeId)
            if previous is None:
                self.scopes[scope.scopeId] = scope
                new_scopes.append(scope)
            elif previous != scope:
                raise _bad_protocol()
        if set(module_scopes) != set(files):
            raise _bad_protocol()
        finished = set()
        for scope in _checkpointed(scopes.values(), check):
            chain = set()
            current = scope
            while current is not None and current.scopeId not in finished:
                if current.scopeId in chain:
                    raise _bad_protocol()
                chain.add(current.scopeId)
                current = scopes.get(current.parentScopeId)
            finished.update(chain)

        symbol_rows = []
        module_paths = set()
        for symbol in _checkpointed(symbols.values(), check):
            scope = scopes.get(symbol.scopeId)
            previous = self.symbols.get(symbol.symbolId)
            if (
                scope is None or scope.file != symbol.file or not _contained(symbol.declRange, scope.range)
                or (symbol.routeRole is not None and symbol.routeRole != files[symbol.file].routeRole)
                or (previous is not None and previous != symbol)
            ):
                raise _bad_protocol()
            if symbol.kind == "module":
                if (
                    module_scopes[symbol.file] != symbol.scopeId or scope.ownerSymbolId != symbol.symbolId
                    or symbol.file in module_paths or symbol.declRange.startOffset or symbol.declRange.endOffset
                    or symbol.routeRole != files[symbol.file].routeRole
                ):
                    raise _bad_protocol()
                module_paths.add(symbol.file)
            if symbol.kind == "anonymous_callback":
                label = f"匿名回调 L{symbol.declRange.startLineNumber}:{symbol.declRange.startColumn}"
                if symbol.name != label or symbol.label != label:
                    raise _bad_protocol()
            if previous is not None:
                continue
            if (
                symbol.symbolId != key(symbol.file, symbol.declRange.startOffset, symbol.kind)
                or secret_rule(symbol.name) or secret_rule(symbol.label)
            ):
                raise _bad_protocol()
            self.symbols[symbol.symbolId] = symbol
            symbol_rows.append((
                self.snapshot, symbol.symbolId, symbol.file, symbol.scopeId, symbol.name, symbol.label,
                symbol.kind, symbol.declRange.startOffset, span_for(symbol.file, symbol.declRange), symbol.routeRole,
            ))
        if module_paths != set(files):
            raise _bad_protocol()

        features, contracts = self._symbol_features(program, symbols)
        sites, observations, candidates, site_features = self._edges(program, symbols, span_for)
        diagnostics = list(program.diagnostics)
        diagnostics.extend(
            Diagnostic(
                code=self.rules[file], severity="warning", programId=program.programId,
                path=file, range=None, message="Evidence unavailable under the content policy",
            )
            for file in files if self.rules[file]
        )
        diagnostic_rows = {}
        for diagnostic in _checkpointed(diagnostics, check):
            if (
                diagnostic.programId != program.programId or diagnostic.severity != "warning"
                or (diagnostic.path is not None and diagnostic.path not in files)
                or secret_rule(diagnostic.message)
                or (diagnostic.range and (
                    diagnostic.path is None or not self.ranges[diagnostic.path].valid(diagnostic.range)
                ))
            ):
                raise _bad_protocol()
            body = diagnostic.model_dump()
            ident = key(body)
            diagnostic_rows[ident] = (
                self.snapshot, ident, program.programId, diagnostic.path,
                diagnostic.range.startOffset if diagnostic.range else None, diagnostic.code, dump(body),
            )

        check()
        with self.store.connect(write=True) as db:
            db.executemany(
                "INSERT OR IGNORE INTO blobs (hash, body) VALUES (?, ?)",
                ((file.contentHash, raw) for file, raw in _checkpointed(new_sources, check) if raw is not None),
            )
            db.executemany(
                "INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)",
                ((self.snapshot, file.path, file.packageId, file.contentHash, file.kind, file.routeRole)
                 for file, _ in _checkpointed(new_sources, check)),
            )
            db.executemany("INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?)",
                           _checkpointed(evidence.values(), check))
            db.executemany(
                "INSERT INTO scopes VALUES (?, ?, ?, ?, ?, ?)",
                ((self.snapshot, scope.scopeId, scope.file, dump(scope.range.model_dump()),
                  scope.parentScopeId, scope.ownerSymbolId) for scope in _checkpointed(new_scopes, check)),
            )
            db.executemany("INSERT INTO symbols VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           _checkpointed(symbol_rows, check))
            db.executemany("INSERT INTO symbol_features VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           _checkpointed(features, check))
            db.executemany("INSERT INTO contract_observations VALUES (?, ?, ?, ?, ?)",
                           _checkpointed(contracts, check))
            db.executemany(
                """INSERT INTO sites (snapshot_id, id, source_id, target_id, path, kind, resolution,
                                      detail, evidence_id, line, internal_module, workspace_module)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(snapshot_id, id) DO UPDATE SET
                      conflict = sites.conflict OR sites.detail <> excluded.detail,
                      internal_module = max(sites.internal_module, excluded.internal_module),
                      workspace_module = max(sites.workspace_module, excluded.workspace_module)
                   WHERE (sites.conflict=0 AND sites.detail <> excluded.detail)
                      OR sites.internal_module < excluded.internal_module
                      OR sites.workspace_module < excluded.workspace_module""",
                _checkpointed(sites, check),
            )
            db.executemany("INSERT INTO observations VALUES (?, ?, ?, ?, ?)", _checkpointed(observations, check))
            db.executemany("INSERT INTO candidates VALUES (?, ?, ?, ?)", _checkpointed(candidates, check))
            db.executemany("INSERT INTO site_features VALUES (?, ?, ?, ?)", _checkpointed(site_features, check))
            db.executemany("INSERT INTO diagnostics VALUES (?, ?, ?, ?, ?, ?, ?)",
                           _checkpointed(diagnostic_rows.values(), check))
            updated = db.execute(
                """UPDATE programs SET counters=?, file_count=?
                   WHERE snapshot_id=? AND id=? AND file_count IS NULL""",
                (dump(program.coverage.model_dump()), len(files), self.snapshot, program.programId),
            )
            if updated.rowcount != 1:
                raise _bad_protocol()
            check()
            self.store.complete_program(db, self.snapshot)

    def _symbol_features(self, program: Success, symbols: dict):
        features = _unique(program.symbolFeatures, lambda feature: feature.symbolId)
        if features.keys() != symbols.keys():
            raise _bad_protocol()
        syntax_rows, contracts = [], []
        for ident, feature in _checkpointed(features.items(), self.checkpoint):
            symbol = symbols[ident]
            parent = symbols.get(feature.parentId)
            if (
                (symbol.kind == "module") != (feature.role == "module")
                or (symbol.kind == "module") != (feature.parentId is None)
                or (feature.parentId is not None and (
                    parent is None or parent.symbolId == ident or parent.file != symbol.file
                    or (parent.kind != "module" and not _contained(symbol.declRange, parent.declRange))
                ))
                or (feature.contractSource == "syntax" and feature.contractHash != feature.contractSyntaxHash)
            ):
                raise _bad_protocol()
            syntax = (feature.parentId, feature.nameHash, feature.role, feature.syntaxRole, feature.bodyHash,
                      feature.structureHash, feature.contractSyntaxHash)
            if ident not in self.symbol_syntax:
                self.symbol_syntax[ident] = syntax
                syntax_rows.append((self.snapshot, ident, *syntax))
            elif self.symbol_syntax[ident] != syntax:
                raise _bad_protocol()
            contracts.append((self.snapshot, ident, program.programId, feature.contractHash, feature.contractSource))
        finished = set()
        for ident in _checkpointed(features, self.checkpoint):
            chain = set()
            while ident is not None and ident not in finished:
                if ident in chain:
                    raise _bad_protocol()
                chain.add(ident)
                ident = features[ident].parentId
            finished.update(chain)
        return syntax_rows, contracts

    def _edges(self, program: Success, symbols: dict, span_for):
        sites, observations, candidates, site_features = [], [], [], []
        counts = Counter()
        multiplicities = Counter(
            (edge.sourceId, edge.kind, edge.features.expressionHash, edge.features.syntaxRole)
            for edge in _checkpointed(program.edges, self.checkpoint)
        )
        ids = set()
        internal = resolved = 0
        workspace = verified_workspace = 0
        for edge in _checkpointed(program.edges, self.checkpoint):
            source = symbols.get(edge.sourceId)
            target = symbols.get(edge.targetId)
            if (
                source is None or (edge.targetId is not None and target is None)
                or any(candidate not in symbols for candidate in edge.candidateIds)
                or edge.programIds != [program.programId]
                or any(secret_rule(value) for value in (edge.externalPackage, edge.declarationLabel) if value)
                or (edge.kind in ("import", "reexport") and (
                    source.kind != "module" or (target is not None and target.kind != "module")
                ))
            ):
                raise _bad_protocol()
            evidence_id = span_for(source.file, edge.siteRange)
            site = key(source.file, edge.siteRange.startOffset, edge.siteRange.endOffset, edge.kind, edge.sourceId)
            syntax = (edge.features.expressionHash, edge.features.syntaxRole)
            if site in ids or multiplicities[edge.sourceId, edge.kind, *syntax] != edge.features.occurrences:
                raise _bad_protocol()
            ids.add(site)
            if site not in self.site_syntax:
                self.site_syntax[site] = syntax
                site_features.append((self.snapshot, site, *syntax))
            elif self.site_syntax[site] != syntax:
                raise _bad_protocol()
            detail = dump({
                "resolution": edge.resolution, "targetId": edge.targetId,
                "candidateSymbolIds": edge.candidateIds, "externalPackage": edge.externalPackage,
                "declarationLabel": edge.declarationLabel, "reason": edge.reason,
            })
            sites.append((
                self.snapshot, site, edge.sourceId, edge.targetId, source.file, edge.kind, edge.resolution,
                detail, evidence_id, edge.siteRange.startLineNumber, edge.internalModule, edge.workspaceModule,
            ))
            observations.append((self.snapshot, site, program.programId, edge.targetId, detail))
            candidates.extend((self.snapshot, site, program.programId, item) for item in edge.candidateIds)
            counts[edge.kind, edge.resolution] += 1
            internal += edge.internalModule
            resolved += edge.internalModule and edge.resolution == "static_declaration"
            workspace += edge.workspaceModule
            verified_workspace += edge.workspaceModule and edge.resolution == "static_declaration"
        counters = program.coverage
        reported = _unique(counters.siteCounts, lambda item: (item.kind, item.resolution))
        if (
            counters.fileCount != len(program.files) or counters.siteCount != len(sites)
            or counts != {kind: item.count for kind, item in reported.items()}
            or (counters.internalModuleResolved, counters.internalModuleTotal) != (resolved, internal)
            or (counters.workspaceModuleResolved, counters.workspaceModuleTotal) != (verified_workspace, workspace)
        ):
            raise _bad_protocol()
        return sites, observations, candidates, site_features

    def coverage(self) -> dict:
        with self.store.connect() as db:
            programs = db.execute(
                "SELECT id, counters FROM programs WHERE snapshot_id=? ORDER BY id", (self.snapshot,),
            ).fetchall()
            if [program["id"] for program in programs if program["counters"]] != self.plan.programs:
                raise _bad_protocol()
            grouped = db.execute(
                """SELECT kind, CASE WHEN conflict THEN 'unknown' ELSE resolution END AS outcome, count(*) count
                   FROM sites WHERE snapshot_id=? GROUP BY kind, outcome ORDER BY kind, outcome""",
                (self.snapshot,),
            ).fetchall()
            conflict, internal, resolved, workspace, verified_workspace = db.execute(
                """SELECT coalesce(sum(conflict),0), coalesce(sum(internal_module),0),
                          coalesce(sum(internal_module AND resolution='static_declaration' AND NOT conflict),0),
                          coalesce(sum(workspace_module),0),
                          coalesce(sum(workspace_module AND resolution='static_declaration' AND NOT conflict),0)
                   FROM sites WHERE snapshot_id=?""",
                (self.snapshot,),
            ).fetchone()
            unavailable = db.execute(
                "SELECT count(*) FROM evidence WHERE snapshot_id=? AND blocked_rule IS NOT NULL",
                (self.snapshot,),
            ).fetchone()[0]
        return {
            "programsPlanned": len(self.plan.programs), "programsCompleted": len(programs),
            "trackedFileCount": len(self.tree), "coveredFileCount": len(self.files),
            "fileCoverage": len(self.files) / len(self.tree) if self.tree else None,
            "uncoveredFiles": [{"path": path, "reason": "outside_programs"} for path in sorted(self.tree - self.files.keys())],
            "siteCounts": [
                {"kind": row["kind"], "resolution": row["outcome"], "count": row["count"]} for row in grouped
            ],
            "conflictSiteCount": conflict, "internalModuleResolved": resolved, "internalModuleTotal": internal,
            "internalModuleResolutionRate": resolved / internal if internal else None,
            "workspaceModuleResolved": verified_workspace, "workspaceModuleTotal": workspace,
            "workspaceModuleResolutionRate": verified_workspace / workspace if workspace else None,
            "unavailableEvidenceCount": unavailable,
            "programs": [{"programId": row["id"], **json.loads(row["counters"])} for row in programs],
        }
