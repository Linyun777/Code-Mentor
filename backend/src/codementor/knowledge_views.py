from typing import Annotated, Literal

from pydantic import AfterValidator, BeforeValidator, Field

from .comparison_views import Side, UnknownDimension
from .protocol import Digest, Range, StrictModel
from .views import ErrorResponse

UnitKind = Literal["entry", "module", "flow"]
EvidenceRole = Literal["direct_impl", "contract", "boundary", "test"]
AnchorKind = Literal["symbol", "site"]
RecallFilter = Literal["attention", "stale", "insufficient", "unreviewed", "valid", "all"]
EvidenceStatus = Literal["valid", "potentially_stale", "insufficient_evidence"]
ReviewBlock = Literal["not_current", "claim_changed", "baseline_changed", "insufficient_evidence"]
MappingStatus = Literal["exact", "aligned", "deleted", "ambiguous", "unmapped"]
Revision = Annotated[int, Field(ge=1, le=2**63 - 1)]


def _plain(value: str) -> str:
    if "\x00" in value or any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise ValueError("Expected Unicode text")
    return value


def _strip(value):
    return value.strip() if isinstance(value, str) else value


Identifier = Annotated[str, Field(min_length=1), AfterValidator(_plain)]
Title = Annotated[str, Field(min_length=1, max_length=120), BeforeValidator(_strip), AfterValidator(_plain)]
ClaimText = Annotated[str, Field(min_length=1, max_length=2000), BeforeValidator(_strip), AfterValidator(_plain)]


class CreateUnit(StrictModel):
    title: Title
    kind: UnitKind
    snapshotId: Identifier
    anchorSymbolId: Identifier


class EditUnit(StrictModel):
    title: Title
    expectedUnitRevision: Revision


class BindingInput(StrictModel):
    role: EvidenceRole
    anchorKind: AnchorKind
    anchorId: Identifier
    evidenceId: Identifier


class CreateClaim(StrictModel):
    text: ClaimText
    snapshotId: Identifier
    bindings: Annotated[list[BindingInput], Field(min_length=1, max_length=8)]


class EditClaim(CreateClaim):
    expectedVersionId: Identifier


class ReviewSelection(StrictModel):
    claimId: Identifier
    claimVersionId: Identifier
    claimRevision: Revision
    expectedReviewId: Identifier | None
    baselineSnapshotId: Identifier
    displayDigest: Digest
    targetEvidenceIds: Annotated[list[Identifier], Field(min_length=1, max_length=8)]


class ReviewBatch(StrictModel):
    repoPath: Annotated[str, Field(pattern=r"^/[^\x00-\x1f]*$"), AfterValidator(_plain)]
    targetSnapshotId: Identifier
    repoGeneration: Annotated[int, Field(ge=0)]
    requestId: Identifier
    items: Annotated[list[ReviewSelection], Field(min_length=1)]


class EvidenceRef(StrictModel):
    snapshotId: str
    evidenceId: str
    anchorKind: AnchorKind
    anchorId: str
    path: str
    range: Range
    availability: Literal["available", "blocked"]


class Binding(StrictModel):
    role: EvidenceRole
    evidence: EvidenceRef


class Unit(StrictModel):
    unitId: str
    repoId: str
    unitRevision: int
    kind: UnitKind
    title: str
    anchorSnapshotId: str
    anchorSymbolId: str
    createdAt: str
    claimCount: int


class Units(StrictModel):
    items: list[Unit]


class ClaimVersion(StrictModel):
    claimVersionId: str
    versionNo: int
    parentVersionId: str | None
    text: str
    authoredSnapshotId: str
    createdAt: str
    bindings: list[Binding]


class LatestReview(StrictModel):
    reviewId: str
    claimVersionId: str
    reviewedSnapshotId: str
    reviewedCommit: str
    reviewedAt: str


class ReviewRecord(LatestReview):
    previousReviewId: str | None
    repoGeneration: int
    batchId: str
    bindings: list[Binding]


class Claim(StrictModel):
    claimId: str
    claimRevision: int
    currentVersion: ClaimVersion
    latestReview: LatestReview | None


class UnitDetails(Unit):
    claims: list[Claim]


class VersionHistory(ClaimVersion):
    reviews: list[ReviewRecord]


class ClaimHistory(StrictModel):
    claimId: str
    items: list[VersionHistory]


class MappedBinding(StrictModel):
    role: EvidenceRole
    source: EvidenceRef
    target: EvidenceRef | None
    mappingStatus: MappingStatus


class RecallReason(StrictModel):
    base: str
    head: str
    changeId: str | None
    objectKind: Literal["symbol", "edge", "site", "file", "observation", "evidence"]
    old: EvidenceRef | None
    new: EvidenceRef | None
    ruleVersion: int
    ruleCode: str
    role: EvidenceRole
    claimVersionId: str
    side: Side
    depth: int | None
    impactAvailable: bool
    missingReason: str | None
    unknownDimension: UnknownDimension | None


class RecallItem(StrictModel):
    unitId: str
    claimId: str
    claimVersionId: str
    currentVersionId: str
    claimRevision: int
    expectedReviewId: str | None
    text: str
    reviewState: Literal["reviewed", "unreviewed"]
    latestReview: LatestReview | None
    baselineSnapshotId: str
    evidenceStatus: EvidenceStatus
    reasons: list[RecallReason]
    canReview: bool
    reviewBlockedReason: ReviewBlock | None
    displayDigest: str
    mappedBindings: list[MappedBinding]


class RecallCounts(StrictModel):
    total: int
    valid: int
    stale: int
    insufficient: int
    attention: int
    unreviewed: int


class Recall(StrictModel):
    repoGeneration: int
    targetSnapshotId: str
    targetCommit: str
    isCurrent: bool
    ruleVersion: int
    excludedNoBaselineCount: int
    counts: RecallCounts
    items: list[RecallItem]


class ReviewedClaim(StrictModel):
    claimId: str
    claimVersionId: str
    reviewId: str
    baselineSnapshotId: str


class ReviewResult(StrictModel):
    requestId: str
    batchId: str
    targetSnapshotId: str
    repoGeneration: int
    items: list[ReviewedClaim]


class ReviewConflictDetails(StrictModel):
    conflictClaimIds: list[str]
    reason: Literal["not_current", "generation_changed", "claim_changed", "digest_mismatch"]


class ReviewConflict(ErrorResponse):
    details: ReviewConflictDetails
