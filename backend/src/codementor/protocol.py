from pathlib import PurePosixPath
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator
from pydantic.json_schema import models_json_schema

SCHEMA_VERSION = 2
FEATURES_VERSION = 1
POLICY_VERSION = 1
ANALYZER_VERSION = "2.0.0"
TYPESCRIPT_VERSION = "5.9.3"

SymbolKind = Literal[
    "module", "function", "anonymous_callback", "method", "class", "interface",
    "type", "enum", "variable", "property", "constructor", "namespace",
]
EdgeKind = Literal["call", "construct", "render", "callback", "import", "reexport"]
Resolution = Literal[
    "static_declaration", "possible_implementation", "external", "local_binding", "unknown",
]
Role = Literal["page", "route_handler"]
Index = Annotated[int, Field(ge=0, le=2_147_483_647)]
Position = Annotated[int, Field(ge=1, le=2_147_483_647)]
Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
Commit = Annotated[str, Field(pattern=r"^[a-f0-9]{40}(?:[a-f0-9]{24})?$")]
RunID = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Label = Annotated[str, Field(min_length=1, max_length=512)]
Reason = Annotated[str, Field(pattern=r"^[a-z][a-z_]{0,79}$")]


def check_relative(value: str) -> str:
    path = PurePosixPath(value)
    if (
        not path.parts or path.is_absolute() or path.as_posix() != value or ".." in path.parts
        or ":" in path.parts[0] or "\\" in value or any(ord(c) < 32 for c in value)
    ):
        raise ValueError("Expected a normalized repository-relative POSIX path")
    return value


RepoPath = Annotated[
    str, Field(min_length=1, pattern=r"^[^/\\\x00-\x1f][^\\\x00-\x1f]*$"),
    AfterValidator(check_relative),
]
InputPath = RepoPath | Literal["."]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class Range(StrictModel):
    startOffset: Index
    endOffset: Index
    startLineNumber: Position
    startColumn: Position
    endLineNumber: Position
    endColumn: Position

    @model_validator(mode="after")
    def order(self):
        if self.endOffset < self.startOffset or (
            self.endLineNumber, self.endColumn
        ) < (self.startLineNumber, self.startColumn):
            raise ValueError("Invalid UTF-16 range")
        return self


class Identity(StrictModel):
    schemaVersion: Literal[2]
    featuresVersion: Literal[1]
    runId: RunID
    programId: RepoPath
    commit: Commit
    policyVersion: Literal[1]


class Request(Identity):
    repoRoot: Annotated[str, Field(pattern=r"^/[^\x00-\x1f]*$")]


class ToolVersions(StrictModel):
    analyzer: Literal["2.0.0"]
    typescript: Literal["5.9.3"]
    node: Annotated[str, Field(pattern=r"^v24\.[0-9]+\.[0-9]+$")]


class Diagnostic(StrictModel):
    code: Annotated[str, Field(pattern=r"^(?:TS[0-9]+|[A-Z][A-Z_0-9]{0,63})$")]
    severity: Literal["warning", "fatal"]
    programId: RepoPath
    path: RepoPath | None
    range: Range | None
    message: Label


class File(StrictModel):
    path: RepoPath
    packageId: Label | None
    contentHash: Digest
    kind: Literal["ts", "tsx"]
    routeRole: Role | None


class Scope(StrictModel):
    scopeId: Digest
    parentScopeId: Digest | None
    file: RepoPath
    range: Range
    ownerSymbolId: Digest | None


class Symbol(StrictModel):
    symbolId: Digest
    name: Label
    label: Label
    kind: SymbolKind
    file: RepoPath
    declRange: Range
    scopeId: Digest
    routeRole: Role | None


class SymbolFeatures(StrictModel):
    symbolId: Digest
    parentId: Digest | None
    nameHash: Digest | None
    role: Literal["module", "named", "default", "overload", "get", "set", "anonymous"]
    syntaxRole: Digest
    bodyHash: Digest
    structureHash: Digest
    contractSyntaxHash: Digest
    contractHash: Digest
    contractSource: Literal["syntax", "checker"]


class SiteFeatures(StrictModel):
    expressionHash: Digest
    syntaxRole: Digest
    occurrences: Position


class Edge(StrictModel):
    sourceId: Digest
    siteRange: Range
    kind: EdgeKind
    resolution: Resolution
    targetId: Digest | None
    candidateIds: list[Digest]
    reason: Reason | None
    programIds: list[RepoPath]
    externalPackage: Label | None
    declarationLabel: Label | None
    internalModule: bool
    workspaceModule: bool
    features: SiteFeatures

    @model_validator(mode="after")
    def interpretation(self):
        if (
            (self.targetId is not None) != (self.resolution == "static_declaration")
            or bool(self.candidateIds) != (self.resolution == "possible_implementation")
            or self.candidateIds != sorted(set(self.candidateIds))
            or (self.externalPackage is not None) != (self.resolution == "external")
            or (self.declarationLabel is not None) != (self.resolution == "external")
            or (self.reason is None) != (self.resolution == "static_declaration")
            or (self.internalModule and self.kind not in ("import", "reexport"))
            or (self.workspaceModule and not self.internalModule)
            or (self.kind == "callback" and self.targetId is not None)
        ):
            raise ValueError("Invalid edge interpretation")
        return self


class Input(StrictModel):
    path: InputPath
    kind: Literal["file", "directory", "entries", "read", "tool"]
    exists: bool
    resolvedPath: InputPath | None
    contentHash: Digest | None
    members: list[Annotated[str, Field(pattern=r"^[dflx]:[^/\x00]+$")]] | None

    @model_validator(mode="after")
    def observation(self):
        if (
            (self.resolvedPath is not None) != self.exists
            or (self.contentHash is not None) != (self.exists and self.kind in ("read", "tool"))
            or (self.members is not None) != (self.exists and self.kind == "entries")
            or (self.members is not None and self.members != sorted(set(self.members)))
            or (self.kind == "tool" and (
                not self.path.startswith("lib.") or not self.path.endswith(".d.ts")
                or "/" in self.path or self.path != self.resolvedPath
            ))
        ):
            raise ValueError("Invalid input observation")
        return self


class Package(StrictModel):
    packageId: Label
    path: InputPath


class SiteCount(StrictModel):
    kind: EdgeKind
    resolution: Resolution
    count: Index


class ProgramCoverage(StrictModel):
    rootFileCount: Index
    fileCount: Index
    siteCount: Index
    siteCounts: list[SiteCount]
    internalModuleResolved: Index
    internalModuleTotal: Index
    workspaceModuleResolved: Index
    workspaceModuleTotal: Index


class Result(Identity):
    toolVersions: ToolVersions
    diagnostics: list[Diagnostic]


class Success(Result):
    ok: Literal[True]
    files: list[File]
    scopes: list[Scope]
    symbols: list[Symbol]
    symbolFeatures: list[SymbolFeatures]
    edges: list[Edge]
    inputs: list[Input]
    coverage: ProgramCoverage


class PlanSuccess(Result):
    ok: Literal[True]
    programs: list[RepoPath]
    packages: list[Package]
    inputs: list[Input]


class Failure(Result):
    ok: Literal[False]
    errorCode: Literal[
        "PROTOCOL_ERROR", "CONFIG_ERROR", "INPUT_BOUNDARY", "INPUT_CHANGED", "ANALYZER_INTERNAL",
    ]


def schema() -> dict:
    return models_json_schema(
        [(model, "validation") for model in (Request, Success, Failure, PlanSuccess)],
        title="CodeMentor Analyzer JSON v2",
    )[1]
