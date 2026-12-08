from typing import Annotated, Literal

from pydantic import Field

from .protocol import Diagnostic, EdgeKind, Range, Resolution, Role, SiteCount, SymbolKind
from .protocol import StrictModel


class RepoItem(StrictModel):
    repoId: str
    name: str
    currentSnapshotId: str | None


class Repositories(StrictModel):
    items: list[RepoItem]


RunState = Literal["running", "published", "reused", "failed"]


class LastRun(StrictModel):
    id: str
    state: RunState
    errorCode: str | None


class ImportRequest(StrictModel):
    path: Annotated[str, Field(pattern=r"^/[^\x00-\x1f]*$")]


class ImportAccepted(StrictModel):
    runId: str
    repoId: str


class ImportErrorDetails(StrictModel):
    changes: dict[str, int]


class ImportError(StrictModel):
    code: str
    message: str
    details: ImportErrorDetails | None


class ImportStatus(ImportAccepted):
    state: RunState
    phase: Literal["checking", "planning", "analyzing", "verifying", "publishing", "done"]
    programsPlanned: int | None
    programsCompleted: int | None
    snapshotId: str | None
    error: ImportError | None


class Program(StrictModel):
    programId: str
    fileCount: int


class ProgramCounters(Program):
    rootFileCount: int
    siteCount: int
    siteCounts: list[SiteCount]
    internalModuleResolved: int
    internalModuleTotal: int
    workspaceModuleResolved: int
    workspaceModuleTotal: int


class Uncovered(StrictModel):
    path: str
    reason: str


class Coverage(StrictModel):
    programsPlanned: int
    programsCompleted: int
    trackedFileCount: int
    coveredFileCount: int
    fileCoverage: float | None
    uncoveredFiles: list[Uncovered]
    siteCounts: list[SiteCount]
    conflictSiteCount: int
    internalModuleResolved: int
    internalModuleTotal: int
    internalModuleResolutionRate: float | None
    workspaceModuleResolved: int
    workspaceModuleTotal: int
    workspaceModuleResolutionRate: float | None
    unavailableEvidenceCount: int
    programs: list[ProgramCounters]


class Status(StrictModel):
    repoId: str
    currentSnapshotId: str | None
    commit: str | None
    lastRun: LastRun | None
    coverage: Coverage | None


class SnapshotView(StrictModel):
    snapshotId: str


class Page(StrictModel):
    nextCursor: str | None


class DiagnosticsPage(Page):
    items: list[Diagnostic]


class SnapshotDiagnostics(SnapshotView, DiagnosticsPage):
    pass


class PackageView(StrictModel):
    packageId: str
    path: str


class Snapshot(SnapshotView):
    commit: str
    environmentFingerprint: str
    packages: list[PackageView]
    programs: list[Program]
    coverage: Coverage
    diagnostics: DiagnosticsPage


class SymbolItem(StrictModel):
    id: str
    label: str
    kind: SymbolKind
    packageId: str | None
    path: str
    declRange: Range
    declEvidenceId: str | None


class SymbolView(SymbolItem):
    name: str


class Symbols(SnapshotView, Page):
    items: list[SymbolView]


class Node(SymbolItem):
    routeRole: Role | None
    inDegree: int
    outDegree: int
    containerName: str | None = None


class GraphEdge(StrictModel):
    id: str
    source: str
    target: str
    kind: EdgeKind
    resolution: Literal["static_declaration"]
    siteEvidenceId: str | None
    sitePath: str
    siteLine: int
    programIds: list[str]


class ProgramObservation(StrictModel):
    programId: str
    resolution: Resolution
    targetId: str | None
    candidateSymbolIds: list[str]
    externalPackage: str | None
    declarationLabel: str | None
    reason: str | None


class Observation(StrictModel):
    siteId: str
    sourceSymbolId: str
    kind: EdgeKind
    resolution: Resolution
    reason: str
    siteEvidenceId: str | None
    externalPackage: str | None
    declarationLabel: str | None
    candidateSymbolIds: list[str]
    programObservations: list[ProgramObservation]


class LocatedObservation(Observation):
    sitePath: str
    siteLine: int


class SymbolObservations(SnapshotView, Page):
    symbolId: str
    items: list[LocatedObservation]
    referencedSymbols: list[SymbolItem]


class Graph(SnapshotView):
    nodes: list[Node]
    edges: list[GraphEdge]
    observations: list[Observation]
    truncated: bool
    truncationReasons: list[Literal["node_limit", "edge_limit", "observation_limit"]]


class Evidence(SnapshotView):
    path: str
    contentHash: str
    text: str
    range: Range
    encoding: Literal["UTF-8"]


class ErrorResponse(StrictModel):
    code: str
    message: str
    requestId: str


class ImportInProgress(ErrorResponse, ImportAccepted):
    pass


class UnavailableEvidence(ErrorResponse, SnapshotView):
    path: str
    range: Range
