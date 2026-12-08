import type {
  AiSettingsResponse,
  ComparisonEdgesResponse,
  ComparisonFilesResponse,
  ComparisonObservationsResponse,
  ComparisonSitesResponse,
  ComparisonSummaryResponse,
  ComparisonSymbolsResponse,
  CreateClaimInput,
  CreateUnitInput,
  EdgeChange,
  EdgeKind,
  EditClaimInput,
  EditUnitInput,
  ErrorBody,
  EvidenceResponse,
  FileChange,
  GraphDepth,
  GraphDirection,
  GraphResponse,
  HistoryResponse,
  ImpactResponse,
  ImportAccepted,
  ImportStatus,
  InvestigationCandidateProjection,
  InvestigationDetail,
  InvestigationPreviewInput,
  InvestigationPreviewResponse,
  InvestigationStartAccepted,
  InvestigationStartInput,
  KnowledgeClaim,
  KnowledgeClaimHistoryResponse,
  KnowledgeUnit,
  KnowledgeUnitDetails,
  KnowledgeUnitsResponse,
  ObservationChange,
  RecallFilter,
  RecallResponse,
  RepositoriesResponse,
  RepoStatus,
  ReviewBatchInput,
  ReviewResult,
  SemanticConsentInput,
  SemanticPreviewResponse,
  SemanticRunAccepted,
  SemanticRunDetail,
  SemanticSubject,
  SnapshotDetail,
  SnapshotDiagnostics,
  SymbolChange,
  SymbolKind,
  SymbolObservationsResponse,
  SymbolsResponse,
  UpdateAiSettingsRequest,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly body: ErrorBody;

  constructor(status: number, body: ErrorBody) {
    super(body.message || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = body.code;
    this.requestId = body.requestId;
    this.body = body;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const fallback: ErrorBody = {
      code: `HTTP_${response.status}`,
      message: response.statusText || "Request failed",
      requestId: "",
    };
    const body =
      parsed && typeof parsed === "object" && "code" in parsed && "message" in parsed
        ? (parsed as ErrorBody)
        : fallback;
    throw new ApiError(response.status, body);
  }
  return parsed as T;
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

export function fetchRepos(signal?: AbortSignal): Promise<RepositoriesResponse> {
  return requestJson("/api/v1/repos", { signal });
}

export function fetchRepoStatus(repoId: string, signal?: AbortSignal): Promise<RepoStatus> {
  return requestJson(`/api/v1/repos/${encodeURIComponent(repoId)}/status`, { signal });
}

export function submitImport(path: string): Promise<ImportAccepted> {
  return requestJson("/api/v1/imports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
}

export function fetchImportStatus(runId: string, signal?: AbortSignal): Promise<ImportStatus> {
  return requestJson(`/api/v1/imports/${encodeURIComponent(runId)}`, { signal });
}

export function fetchSnapshot(snapshotId: string, signal?: AbortSignal): Promise<SnapshotDetail> {
  return requestJson(`/api/v1/snapshots/${encodeURIComponent(snapshotId)}`, { signal });
}

export function fetchDiagnostics(
  snapshotId: string,
  params: { limit?: number; cursor?: string | null },
  signal?: AbortSignal,
): Promise<SnapshotDiagnostics> {
  const qs = buildQuery({ limit: params.limit ?? 50, cursor: params.cursor });
  return requestJson(`/api/v1/snapshots/${encodeURIComponent(snapshotId)}/diagnostics${qs}`, { signal });
}

export interface SymbolSearchParams {
  q: string;
  packageId: string | null;
  kind: SymbolKind | null;
  ignoreCase: boolean;
  includeTests?: boolean;
  limit?: number;
  cursor?: string | null;
}

export function fetchSymbols(
  snapshotId: string,
  params: SymbolSearchParams,
  signal?: AbortSignal,
): Promise<SymbolsResponse> {
  const qs = buildQuery({
    q: params.q,
    packageId: params.packageId,
    kind: params.kind,
    ignoreCase: params.ignoreCase ? "true" : undefined,
    includeTests: params.includeTests,
    limit: params.limit ?? 50,
    cursor: params.cursor,
  });
  return requestJson(`/api/v1/snapshots/${encodeURIComponent(snapshotId)}/symbols${qs}`, { signal });
}

export interface GraphQueryParams {
  root: string;
  direction: GraphDirection;
  depth?: GraphDepth;
  kinds: EdgeKind[];
  crossPackage: boolean;
  includeTests?: boolean;
}

export function fetchGraph(
  snapshotId: string,
  params: GraphQueryParams,
  signal?: AbortSignal,
): Promise<GraphResponse> {
  const qs = buildQuery({
    root: params.root,
    direction: params.direction,
    depth: params.depth ?? 1,
    kinds: params.kinds.join(","),
    crossPackage: params.crossPackage ? "true" : "false",
    includeTests: params.includeTests,
  });
  return requestJson(`/api/v1/snapshots/${encodeURIComponent(snapshotId)}/graph${qs}`, { signal });
}

export interface ObservationsQueryParams {
  kinds: EdgeKind[];
  limit?: number;
  cursor?: string | null;
}

export function fetchSymbolObservations(
  snapshotId: string,
  symbolId: string,
  params: ObservationsQueryParams,
  signal?: AbortSignal,
): Promise<SymbolObservationsResponse> {
  const qs = buildQuery({
    kinds: params.kinds.length > 0 ? params.kinds.join(",") : undefined,
    limit: params.limit ?? 50,
    cursor: params.cursor,
  });
  return requestJson(
    `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/symbols/${encodeURIComponent(symbolId)}/observations${qs}`,
    { signal },
  );
}

export function fetchEvidence(
  snapshotId: string,
  evidenceId: string,
  signal?: AbortSignal,
): Promise<EvidenceResponse> {
  return requestJson(
    `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/evidence/${encodeURIComponent(evidenceId)}`,
    { signal },
  );
}

// --- Stage 2: History & Comparison API ---

function comparisonBaseUrl(repoId: string, base: string, head: string): string {
  return `/api/v1/repos/${encodeURIComponent(repoId)}/comparisons/${encodeURIComponent(base)}/${encodeURIComponent(head)}`;
}

export function fetchRepoHistory(
  repoId: string,
  params: { limit?: number; cursor?: string | null } = {},
  signal?: AbortSignal,
): Promise<HistoryResponse> {
  const qs = buildQuery({ limit: params.limit ?? 50, cursor: params.cursor });
  return requestJson(`/api/v1/repos/${encodeURIComponent(repoId)}/snapshots${qs}`, { signal });
}

export function fetchComparisonSummary(
  repoId: string,
  base: string,
  head: string,
  signal?: AbortSignal,
): Promise<ComparisonSummaryResponse> {
  return requestJson(comparisonBaseUrl(repoId, base, head), { signal });
}

export function fetchComparisonFiles(
  repoId: string,
  base: string,
  head: string,
  params: {
    change?: FileChange | null;
    q?: string;
    ignoreCase?: boolean;
    limit?: number;
    cursor?: string | null;
  },
  signal?: AbortSignal,
): Promise<ComparisonFilesResponse> {
  const qs = buildQuery({
    change: params.change,
    q: params.q,
    ignoreCase: params.ignoreCase ? "true" : undefined,
    limit: params.limit ?? 50,
    cursor: params.cursor,
  });
  return requestJson(`${comparisonBaseUrl(repoId, base, head)}/files${qs}`, { signal });
}

export function fetchComparisonSymbols(
  repoId: string,
  base: string,
  head: string,
  params: {
    change?: SymbolChange | null;
    q?: string;
    packageId?: string | null;
    ignoreCase?: boolean;
    limit?: number;
    cursor?: string | null;
  },
  signal?: AbortSignal,
): Promise<ComparisonSymbolsResponse> {
  const qs = buildQuery({
    change: params.change,
    q: params.q,
    packageId: params.packageId,
    ignoreCase: params.ignoreCase ? "true" : undefined,
    limit: params.limit ?? 50,
    cursor: params.cursor,
  });
  return requestJson(`${comparisonBaseUrl(repoId, base, head)}/symbols${qs}`, { signal });
}

export function fetchComparisonEdges(
  repoId: string,
  base: string,
  head: string,
  params: {
    change?: EdgeChange | null;
    q?: string;
    packageId?: string | null;
    ignoreCase?: boolean;
    limit?: number;
    cursor?: string | null;
  },
  signal?: AbortSignal,
): Promise<ComparisonEdgesResponse> {
  const qs = buildQuery({
    change: params.change,
    q: params.q,
    packageId: params.packageId,
    ignoreCase: params.ignoreCase ? "true" : undefined,
    limit: params.limit ?? 50,
    cursor: params.cursor,
  });
  return requestJson(`${comparisonBaseUrl(repoId, base, head)}/edges${qs}`, { signal });
}

export function fetchComparisonEdgeSites(
  repoId: string,
  base: string,
  head: string,
  changeId: string,
  params: { limit?: number; cursor?: string | null } = {},
  signal?: AbortSignal,
): Promise<ComparisonSitesResponse> {
  const qs = buildQuery({ limit: params.limit ?? 50, cursor: params.cursor });
  return requestJson(
    `${comparisonBaseUrl(repoId, base, head)}/edges/${encodeURIComponent(changeId)}/sites${qs}`,
    { signal },
  );
}

export function fetchComparisonObservations(
  repoId: string,
  base: string,
  head: string,
  params: {
    symbolChangeId?: string | null;
    change?: ObservationChange | null;
    limit?: number;
    cursor?: string | null;
  },
  signal?: AbortSignal,
): Promise<ComparisonObservationsResponse> {
  const qs = buildQuery({
    symbolChangeId: params.symbolChangeId,
    change: params.change,
    limit: params.limit ?? 50,
    cursor: params.cursor,
  });
  return requestJson(`${comparisonBaseUrl(repoId, base, head)}/observations${qs}`, { signal });
}

export function fetchComparisonImpact(
  repoId: string,
  base: string,
  head: string,
  changeId: string,
  depth = 2,
  signal?: AbortSignal,
): Promise<ImpactResponse> {
  const qs = buildQuery({ changeId, depth });
  return requestJson(`${comparisonBaseUrl(repoId, base, head)}/impact${qs}`, { signal });
}

// --- Stage 3A: Deterministic Knowledge & Review API ---

function knowledgeBaseUrl(repoId: string): string {
  return `/api/v1/repos/${encodeURIComponent(repoId)}/knowledge`;
}

export function fetchKnowledgeUnits(
  repoId: string,
  params: { snapshotId?: string | null; anchorSymbolId?: string | null } = {},
  signal?: AbortSignal,
): Promise<KnowledgeUnitsResponse> {
  const qs = buildQuery({
    snapshotId: params.snapshotId,
    anchorSymbolId: params.anchorSymbolId,
  });
  return requestJson(`${knowledgeBaseUrl(repoId)}/units${qs}`, { signal });
}

export function createKnowledgeUnit(
  repoId: string,
  input: CreateUnitInput,
): Promise<KnowledgeUnit> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/units`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function fetchKnowledgeUnitDetails(
  repoId: string,
  unitId: string,
  signal?: AbortSignal,
): Promise<KnowledgeUnitDetails> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/units/${encodeURIComponent(unitId)}`, { signal });
}

export function editKnowledgeUnit(
  repoId: string,
  unitId: string,
  input: EditUnitInput,
): Promise<KnowledgeUnit> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/units/${encodeURIComponent(unitId)}/edit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function createKnowledgeClaim(
  repoId: string,
  unitId: string,
  input: CreateClaimInput,
): Promise<KnowledgeClaim> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/units/${encodeURIComponent(unitId)}/claims`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function editKnowledgeClaim(
  repoId: string,
  claimId: string,
  input: EditClaimInput,
): Promise<KnowledgeClaim> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/claims/${encodeURIComponent(claimId)}/versions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function fetchKnowledgeClaimHistory(
  repoId: string,
  claimId: string,
  signal?: AbortSignal,
): Promise<KnowledgeClaimHistoryResponse> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/claims/${encodeURIComponent(claimId)}/versions`, {
    signal,
  });
}

export interface KnowledgeRecallParams {
  head: string;
  base?: string | null;
  unitId?: string | null;
  status?: RecallFilter;
  includeSemantic?: boolean;
}

export function fetchKnowledgeRecall(
  repoId: string,
  params: KnowledgeRecallParams,
  signal?: AbortSignal,
): Promise<RecallResponse> {
  const qs = buildQuery({
    head: params.head,
    base: params.base,
    unitId: params.unitId,
    status: params.status ?? "attention",
    includeSemantic: params.includeSemantic ? "true" : undefined,
  });
  return requestJson(`${knowledgeBaseUrl(repoId)}/recall${qs}`, { signal });
}

export function submitKnowledgeReviewBatch(
  repoId: string,
  input: ReviewBatchInput,
): Promise<ReviewResult> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

// --- Stage 3B: Controlled Semantic Preview & Runs API ---

export function previewSemantic(
  repoId: string,
  subject: SemanticSubject,
  signal?: AbortSignal,
): Promise<SemanticPreviewResponse> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/semantic/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(subject),
    signal,
  });
}

export function confirmSemanticRun(
  repoId: string,
  consent: SemanticConsentInput,
  signal?: AbortSignal,
): Promise<SemanticRunAccepted> {
  return requestJson(`${knowledgeBaseUrl(repoId)}/semantic/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(consent),
    signal,
  });
}

export function fetchSemanticRun(
  repoId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<SemanticRunDetail> {
  return requestJson(
    `${knowledgeBaseUrl(repoId)}/semantic/runs/${encodeURIComponent(runId)}`,
    { signal },
  );
}

// --- Stage 3C: Bounded Read-Only Investigations & Candidate Projection API ---

function investigationsBaseUrl(repoId: string): string {
  return `/api/v1/repos/${encodeURIComponent(repoId)}/investigations`;
}

export function previewInvestigation(
  repoId: string,
  input: InvestigationPreviewInput,
  signal?: AbortSignal,
): Promise<InvestigationPreviewResponse> {
  return requestJson(`${investigationsBaseUrl(repoId)}/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
}

export function startInvestigation(
  repoId: string,
  input: InvestigationStartInput,
  signal?: AbortSignal,
): Promise<InvestigationStartAccepted> {
  return requestJson(investigationsBaseUrl(repoId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
}

export function fetchInvestigation(
  repoId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<InvestigationDetail> {
  return requestJson(`${investigationsBaseUrl(repoId)}/${encodeURIComponent(runId)}`, {
    signal,
  });
}

export function cancelInvestigation(
  repoId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<InvestigationDetail> {
  return requestJson(`${investigationsBaseUrl(repoId)}/${encodeURIComponent(runId)}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal,
  });
}

export function fetchInvestigationCandidate(
  repoId: string,
  runId: string,
  candidateId: string,
  signal?: AbortSignal,
): Promise<InvestigationCandidateProjection> {
  return requestJson(
    `${investigationsBaseUrl(repoId)}/${encodeURIComponent(runId)}/candidates/${encodeURIComponent(candidateId)}`,
    { signal },
  );
}

// --- AI Settings API ---

export function fetchAiSettings(signal?: AbortSignal): Promise<AiSettingsResponse> {
  return requestJson("/api/v1/settings/ai", { signal });
}

export function updateAiSettings(
  payload: UpdateAiSettingsRequest,
  signal?: AbortSignal,
): Promise<AiSettingsResponse> {
  return requestJson("/api/v1/settings/ai", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
}
