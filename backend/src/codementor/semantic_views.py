import re
from typing import Annotated, Literal

from pydantic import BeforeValidator, Field, field_validator, model_validator

from .knowledge_views import EvidenceRef, EvidenceRole, Identifier, Recall, RecallItem
from .protocol import Digest, Range, RunID, StrictModel
from .views import ErrorResponse

MODEL_NAME = re.compile(r"[A-Za-z0-9._:/-]{1,100}")
ModelName = Annotated[str, Field(min_length=1, max_length=100, pattern=f"^{MODEL_NAME.pattern}$")]
KeySource = Literal["config", "env", "none"]


def valid_api_key(value: str) -> bool:
    return bool(value) and all(33 <= ord(char) <= 126 for char in value)


class SavedSettings(StrictModel):
    semanticEnabled: bool | None = None
    investigationsEnabled: bool | None = None
    model: ModelName | None = None
    apiKey: str | None = Field(default=None, repr=False, json_schema_extra={"writeOnly": True})

    @field_validator("apiKey")
    @classmethod
    def valid_key(cls, value):
        if value and not valid_api_key(value):
            raise ValueError("The API key must contain only printable ASCII without whitespace")
        return value or None


class SettingsUpdate(SavedSettings):
    clearApiKey: bool = False

    @model_validator(mode="after")
    def one_key_action(self):
        if self.clearApiKey and self.apiKey:
            raise ValueError("Choose either saving or clearing the API key")
        return self


class SettingsView(StrictModel):
    semanticEnabled: bool
    investigationsEnabled: bool
    provider: Literal["deepseek"]
    baseUrl: str
    model: str
    hasApiKey: bool
    apiKeySource: KeySource
    maskedApiKey: str | None
    llmSdkInstalled: bool
    dailyLimit: int | None = None


Priority = Literal["high", "normal", "low"]
OverrideCode = Literal["contract_changed", "edge_changed", "unknown_dimension", "incomplete_context", "unsupported_low"]
LimitationCode = Literal["missing_side", "unresolved", "conflict", "unknown_dimension", "excerpt_truncated", "optional_omitted"]
LocalReason = Literal[
    "disabled", "not_configured", "no_change", "not_in_baseline", "insufficient_evidence",
    "policy_blocked", "insufficient_context",
]
FallbackReason = Literal[
    "timeout", "provider_auth", "provider_error", "rate_limited", "refused", "incomplete",
    "invalid_output", "invalid_citation", "policy_blocked", "interrupted",
]
RunStatus = Literal["running", "ready", "fallback", "superseded"]


class ClaimSubject(StrictModel):
    kind: Literal["claim"]
    unitId: Identifier
    claimId: Identifier
    claimVersionId: Identifier
    head: Identifier
    base: Identifier | None = None
    displayDigest: Digest


class EntrySubject(StrictModel):
    kind: Literal["entry"]
    snapshotId: Identifier
    symbolId: Identifier


Subject = Annotated[ClaimSubject | EntrySubject, Field(discriminator="kind")]


def _consent(value):
    if value is not True:
        raise ValueError("Explicit confirmation is required")
    return value


class Consent(StrictModel):
    previewId: RunID
    contextDigest: Digest
    consent: Annotated[Literal[True], BeforeValidator(_consent)]


class CitedEvidence(EvidenceRef):
    evidenceKey: str
    role: EvidenceRole
    excerptRange: Range | None


class Citation(StrictModel):
    factId: str
    factText: str
    base: str
    head: str
    changeId: str | None
    impactAvailable: bool
    old: CitedEvidence | None
    new: CitedEvidence | None


class FactSelection(StrictModel):
    factId: str
    evidenceKeys: Annotated[list[str], Field(min_length=1, max_length=2)]


class Explanation(StrictModel):
    text: Annotated[str, Field(min_length=1, max_length=800)]
    factIds: Annotated[list[str], Field(min_length=1, max_length=6)]


class PriorityReason(Explanation):
    text: Annotated[str, Field(min_length=1, max_length=300)]


Facts = Annotated[list[FactSelection], Field(min_length=1, max_length=6)]
Unknowns = Annotated[list[Annotated[str, Field(min_length=1, max_length=300)]], Field(max_length=6)]


class ModelCard(StrictModel):
    facts: Facts
    interpretation: Explanation
    priority: Priority
    priorityReason: PriorityReason
    unknowns: Unknowns


class Card(StrictModel):
    facts: Facts
    interpretation: Explanation
    priorityReason: PriorityReason | None
    unknowns: Unknowns
    suggestedPriority: Priority | None
    effectivePriority: Priority | None
    priorityOverrideReason: OverrideCode | None
    coreLimitations: list[LimitationCode]


class Budget(StrictModel):
    maxExcerpts: int
    maxExcerptBytes: int
    maxRequestBytes: int
    maxOutputTokens: int
    timeoutSeconds: int
    dailyLimit: int | None = None
    maxConcurrent: int


class Outbound(StrictModel):
    bodyText: str
    byteLength: int


class Preview(StrictModel):
    subject: Subject
    disposition: Literal["ready", "local_only"]
    reason: LocalReason | None
    message: str | None
    previewId: str | None
    expiresAt: str | None
    contextDigest: str | None
    provider: str
    model: str
    outbound: Outbound | None
    citations: list[Citation]
    omittedCount: int
    budget: Budget
    existingRunId: str | None
    validationDetail: str | None = None


class RunAccepted(StrictModel):
    runId: str
    status: RunStatus


class Usage(StrictModel):
    inputTokens: int | None
    outputTokens: int | None


class Trace(StrictModel):
    provider: str
    model: str
    responseModel: str | None
    templateVersion: str
    templateHash: str
    policyVersion: str
    policyHash: str
    selectionVersion: str
    schemaVersion: str
    schemaHash: str
    budget: Budget
    requestBytes: int
    startedAt: str
    finishedAt: str | None
    usage: Usage
    durationMs: int | None
    validationDetail: str | None = None


class RunDetail(RunAccepted):
    subject: Subject
    contextDigest: str
    trace: Trace
    card: Card | None
    citations: list[Citation]
    fallbackReason: FallbackReason | None


class SemanticSummary(RunAccepted):
    contextDigest: str
    suggestedPriority: Priority | None
    effectivePriority: Priority | None
    fallbackReason: FallbackReason | None


class SemanticRecallItem(RecallItem):
    semantic: SemanticSummary | None


class SemanticRecall(Recall):
    items: list[SemanticRecallItem]


class LimitDetails(StrictModel):
    used: int
    limit: int
    resetsAt: str | None


class LimitError(ErrorResponse):
    code: Literal["SEMANTIC_IN_PROGRESS", "SEMANTIC_QUOTA_EXCEEDED"]
    details: LimitDetails
