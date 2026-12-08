from typing import Literal

from .protocol import EdgeKind, Range, Resolution, StrictModel, SymbolKind
from .views import Coverage, Page

FileChange = Literal["added", "deleted", "modified", "moved", "unknown"]
SymbolChange = Literal[
    "added", "deleted", "moved", "renamed", "contract_changed", "body_changed", "relations_changed",
    "resolution_only", "ambiguous", "unknown", "unchanged",
]
EdgeChange = Literal["added", "removed", "site_changed", "uncertain", "unchanged"]
ObservationChange = Literal["added", "removed", "changed", "uncertain"]
Side = Literal["old", "new", "both"]
MatchRule = Literal["same_file_content", "descriptor", "legacy_descriptor", "file_rename", "structure", "anonymous_syntax"]
Dimension = Literal["identity", "body", "contract", "relations"]
UnknownReason = Literal["missing_features", "program_conflict", "incompatible_features", "insufficient_coverage",
                        "uncertain_match", "multiple_candidates", "uncertain_site"]
RenameStatus = Literal["available", "not_requested", "hintsUnavailable"]


class HistoryItem(StrictModel):
    snapshotId: str
    commit: str
    environmentFingerprint: str | None
    featuresVersion: int | None
    current: bool
    seq: int


class History(Page):
    repoId: str
    items: list[HistoryItem]


class PairView(StrictModel):
    repoId: str
    base: str
    head: str
    baseCommit: str
    headCommit: str
    algorithmVersion: int


class Capabilities(StrictModel):
    schemaVersion: int
    featuresVersion: int | None
    filePolicyVersion: int | None
    algorithmVersion: int | None
    toolchain: dict[str, str] | None
    environmentFingerprint: str | None
    coverage: Coverage | None
    renameBaseCommit: str | None
    renameStatus: RenameStatus | None
    renameHintCount: int
    contractConflictCount: int


class Counts(StrictModel):
    total: int
    byChange: dict[str, int]


class Summary(StrictModel):
    files: Counts
    symbols: Counts
    edges: Counts
    sites: Counts
    observations: Counts
    unknown: int
    ambiguous: int
    fileScope: Literal["tracked_files", "indexed_files"]
    featuresComparable: bool
    base: Capabilities
    head: Capabilities
    warnings: list[str]


class ComparisonSummary(PairView):
    summary: Summary


class FileRef(StrictModel):
    snapshotId: str
    path: str
    mode: str | None
    blobOid: str | None


class FileRow(StrictModel):
    changeId: str
    change: FileChange
    old: FileRef | None
    new: FileRef | None
    similarity: int | None
    reason: UnknownReason | None


class SymbolRef(StrictModel):
    snapshotId: str
    symbolId: str
    label: str
    kind: SymbolKind
    packageId: str | None
    path: str
    range: Range
    evidenceId: str | None


class UnknownDimension(StrictModel):
    dimension: Dimension
    reason: UnknownReason


class SymbolRow(StrictModel):
    changeId: str
    lineageKey: str | None
    old: SymbolRef | None
    new: SymbolRef | None
    matchStatus: Literal["matched", "added", "deleted", "ambiguous", "unknown"]
    matchRule: MatchRule | None
    changes: list[SymbolChange]
    unknownDimensions: list[UnknownDimension]
    candidates: list[SymbolRef]
    reason: UnknownReason | None


class SiteRef(StrictModel):
    snapshotId: str
    siteId: str
    path: str
    range: Range
    evidenceId: str
    kind: EdgeKind


class SitePreview(StrictModel):
    oldSite: SiteRef | None
    newSite: SiteRef | None


class SiteRow(SitePreview):
    id: str
    siteStatus: EdgeChange


class Endpoints(StrictModel):
    source: SymbolRef
    target: SymbolRef


class EdgeRow(StrictModel):
    changeId: str
    change: EdgeChange
    kind: EdgeKind
    old: Endpoints | None
    new: Endpoints | None
    oldCount: int
    newCount: int
    preview: SitePreview
    reason: UnknownReason | None


class ProgramInterpretation(StrictModel):
    programId: str
    resolution: Resolution
    target: SymbolRef | None
    candidates: list[SymbolRef]
    reason: str | None
    externalPackage: str | None
    declarationLabel: str | None


class SiteInterpretation(StrictModel):
    site: SiteRef
    resolution: Resolution
    reason: str | None
    programObservations: list[ProgramInterpretation]


class ObservationRow(StrictModel):
    changeId: str
    symbolChangeId: str
    change: ObservationChange
    old: SiteInterpretation | None
    new: SiteInterpretation | None


class Files(PairView, Page):
    items: list[FileRow]


class Symbols(PairView, Page):
    items: list[SymbolRow]


class Edges(PairView, Page):
    items: list[EdgeRow]


class Sites(PairView, Page):
    changeId: str
    items: list[SiteRow]


class Observations(PairView, Page):
    items: list[ObservationRow]


class ImpactNode(StrictModel):
    id: str
    side: Side
    depth: int
    isDirectCaller: bool
    old: SymbolRef | None
    new: SymbolRef | None
    changes: list[SymbolChange]


class ImpactEdge(SiteRow):
    source: str
    target: str
    side: Side


class Impact(PairView):
    roots: list[str]
    nodes: list[ImpactNode]
    edges: list[ImpactEdge]
    depth: int
    truncated: bool
    truncationReasons: list[Literal["node_limit", "edge_limit"]]
