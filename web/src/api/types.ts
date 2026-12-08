export type SymbolKind =
  | "module"
  | "function"
  | "anonymous_callback"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "property"
  | "constructor"
  | "namespace";

export type EdgeKind = "call" | "construct" | "render" | "callback" | "import" | "reexport";

export type Resolution =
  | "static_declaration"
  | "possible_implementation"
  | "external"
  | "local_binding"
  | "unknown";

export type RouteRole = "page" | "route_handler";
export type RunState = "running" | "published" | "reused" | "failed";
export type ImportPhase = "checking" | "planning" | "analyzing" | "verifying" | "publishing" | "done";
export type GraphDirection = "in" | "out" | "both";
export type GraphDepth = 1 | 2 | 3;
export type TruncationReason = "node_limit" | "edge_limit" | "observation_limit";

export interface SourceRange {
  startOffset: number;
  endOffset: number;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface RepoItem {
  repoId: string;
  name: string;
  currentSnapshotId: string | null;
}

export interface RepositoriesResponse {
  items: RepoItem[];
}

export interface LastRun {
  id: string;
  state: RunState;
  errorCode: string | null;
}

export interface ImportAccepted {
  runId: string;
  repoId: string;
}

export interface ImportErrorDetails {
  changes: Record<string, number>;
}

export interface ImportError {
  code: string;
  message: string;
  details: ImportErrorDetails | null;
}

export interface ImportStatus {
  runId: string;
  repoId: string;
  state: RunState;
  phase: ImportPhase;
  programsPlanned: number | null;
  programsCompleted: number | null;
  snapshotId: string | null;
  error: ImportError | null;
}

export interface SiteCount {
  kind: EdgeKind;
  resolution: Resolution;
  count: number;
}

export interface ProgramCounters {
  programId: string;
  fileCount: number;
  rootFileCount: number;
  siteCount: number;
  siteCounts: SiteCount[];
  internalModuleResolved: number;
  internalModuleTotal: number;
  workspaceModuleResolved: number;
  workspaceModuleTotal: number;
}

export interface UncoveredFile {
  path: string;
  reason: string;
}

export interface Coverage {
  programsPlanned: number;
  programsCompleted: number;
  trackedFileCount: number;
  coveredFileCount: number;
  fileCoverage: number | null;
  uncoveredFiles: UncoveredFile[];
  siteCounts: SiteCount[];
  conflictSiteCount: number;
  internalModuleResolved: number;
  internalModuleTotal: number;
  internalModuleResolutionRate: number | null;
  workspaceModuleResolved: number;
  workspaceModuleTotal: number;
  workspaceModuleResolutionRate: number | null;
  unavailableEvidenceCount: number;
  programs: ProgramCounters[];
}

export interface RepoStatus {
  repoId: string;
  currentSnapshotId: string | null;
  commit: string | null;
  lastRun: LastRun | null;
  coverage: Coverage | null;
}

export interface Diagnostic {
  code: string;
  severity: "warning" | "fatal";
  programId: string;
  path: string | null;
  range: SourceRange | null;
  message: string;
}

export interface DiagnosticsPage {
  items: Diagnostic[];
  nextCursor: string | null;
}

export interface SnapshotDiagnostics extends DiagnosticsPage {
  snapshotId: string;
}

export interface PackageView {
  packageId: string;
  path: string;
}

export interface ProgramSummary {
  programId: string;
  fileCount: number;
}

export interface SnapshotDetail {
  snapshotId: string;
  commit: string;
  environmentFingerprint: string;
  packages: PackageView[];
  programs: ProgramSummary[];
  coverage: Coverage;
  diagnostics: DiagnosticsPage;
}

export interface SymbolItem {
  id: string;
  label: string;
  kind: SymbolKind;
  packageId: string | null;
  path: string;
  declRange: SourceRange;
  declEvidenceId: string | null;
}

export interface SymbolView extends SymbolItem {
  name: string;
}

export interface SymbolsResponse {
  snapshotId: string;
  items: SymbolView[];
  nextCursor: string | null;
}

export interface GraphNode extends SymbolItem {
  routeRole: RouteRole | null;
  inDegree: number;
  outDegree: number;
  containerName?: string | null;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  resolution: "static_declaration";
  siteEvidenceId: string | null;
  sitePath: string;
  siteLine: number;
  programIds: string[];
}

export interface ProgramObservation {
  programId: string;
  resolution: Resolution;
  targetId: string | null;
  candidateSymbolIds: string[];
  externalPackage: string | null;
  declarationLabel: string | null;
  reason: string | null;
}

export interface Observation {
  siteId: string;
  sourceSymbolId: string;
  kind: EdgeKind;
  resolution: Resolution;
  reason: string;
  siteEvidenceId: string | null;
  externalPackage: string | null;
  declarationLabel: string | null;
  candidateSymbolIds: string[];
  programObservations: ProgramObservation[];
}

export interface LocatedObservation extends Observation {
  sitePath: string;
  siteLine: number;
}

export interface SymbolObservationsResponse {
  snapshotId: string;
  symbolId: string;
  items: LocatedObservation[];
  nextCursor: string | null;
  referencedSymbols: SymbolItem[];
}

export interface GraphResponse {
  snapshotId: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  observations: Observation[];
  truncated: boolean;
  truncationReasons: TruncationReason[];
}

export interface EvidenceResponse {
  snapshotId: string;
  path: string;
  contentHash: string;
  text: string;
  range: SourceRange;
  encoding: "UTF-8";
}

export interface ErrorBody {
  code: string;
  message: string;
  requestId: string;
  runId?: string;
  repoId?: string;
  snapshotId?: string;
  path?: string;
  range?: SourceRange;
  changes?: Record<string, number>;
  details?: Partial<ReviewConflictDetails> & {
    changes?: Record<string, number>;
    used?: number;
    limit?: number;
    resetsAt?: string | null;
    reason?: ReviewConflictDetails["reason"] | InvestigationSupersededReason;
  };
}

// --- Stage 2: Evolution & Comparison Types ---

export type FileChange = "added" | "deleted" | "modified" | "moved" | "unknown";

export type SymbolChange =
  | "added"
  | "deleted"
  | "moved"
  | "renamed"
  | "contract_changed"
  | "body_changed"
  | "relations_changed"
  | "resolution_only"
  | "ambiguous"
  | "unknown"
  | "unchanged";

export type EdgeChange = "added" | "removed" | "site_changed" | "uncertain" | "unchanged";
export type ObservationChange = "added" | "removed" | "changed" | "uncertain";
export type ComparisonSide = "old" | "new" | "both";
export type MatchRule =
  | "same_file_content"
  | "descriptor"
  | "legacy_descriptor"
  | "file_rename"
  | "structure"
  | "anonymous_syntax";
export type EvolutionDimension = "identity" | "body" | "contract" | "relations";
export type UnknownReason =
  | "missing_features"
  | "program_conflict"
  | "incompatible_features"
  | "insufficient_coverage"
  | "uncertain_match"
  | "multiple_candidates"
  | "uncertain_site";
export type RenameStatus = "available" | "not_requested" | "hintsUnavailable";

export interface HistoryItem {
  snapshotId: string;
  commit: string;
  environmentFingerprint: string | null;
  featuresVersion: number | null;
  current: boolean;
  seq: number;
}

export interface HistoryResponse {
  repoId: string;
  items: HistoryItem[];
  nextCursor: string | null;
}

export interface PairView {
  repoId: string;
  base: string;
  head: string;
  baseCommit: string;
  headCommit: string;
  algorithmVersion: number;
}

export interface SnapshotCapabilities {
  schemaVersion: number;
  featuresVersion: number | null;
  filePolicyVersion: number | null;
  algorithmVersion: number | null;
  toolchain: Record<string, string> | null;
  environmentFingerprint: string | null;
  coverage: Coverage | null;
  renameBaseCommit: string | null;
  renameStatus: RenameStatus | null;
  renameHintCount: number;
  contractConflictCount: number;
}

export interface ChangeCounts {
  total: number;
  byChange: Record<string, number>;
}

export interface ComparisonSummaryData {
  files: ChangeCounts;
  symbols: ChangeCounts;
  edges: ChangeCounts;
  sites: ChangeCounts;
  observations: ChangeCounts;
  unknown: number;
  ambiguous: number;
  fileScope: "tracked_files" | "indexed_files";
  featuresComparable: boolean;
  base: SnapshotCapabilities;
  head: SnapshotCapabilities;
  warnings: string[];
}

export interface ComparisonSummaryResponse extends PairView {
  summary: ComparisonSummaryData;
}

export interface FileRef {
  snapshotId: string;
  path: string;
  mode: string | null;
  blobOid: string | null;
}

export interface FileChangeRow {
  changeId: string;
  change: FileChange;
  old: FileRef | null;
  new: FileRef | null;
  similarity: number | null;
  reason: UnknownReason | null;
}

export interface SymbolRef {
  snapshotId: string;
  symbolId: string;
  label: string;
  kind: SymbolKind;
  packageId: string | null;
  path: string;
  range: SourceRange;
  evidenceId: string | null;
}

export interface UnknownDimension {
  dimension: EvolutionDimension;
  reason: UnknownReason;
}

export interface SymbolChangeRow {
  changeId: string;
  lineageKey: string | null;
  old: SymbolRef | null;
  new: SymbolRef | null;
  matchStatus: "matched" | "added" | "deleted" | "ambiguous" | "unknown";
  matchRule: MatchRule | null;
  changes: SymbolChange[];
  unknownDimensions: UnknownDimension[];
  candidates: SymbolRef[];
  reason: UnknownReason | null;
}

export interface SiteRef {
  snapshotId: string;
  siteId: string;
  path: string;
  range: SourceRange;
  evidenceId: string;
  kind: EdgeKind;
}

export interface SitePreview {
  oldSite: SiteRef | null;
  newSite: SiteRef | null;
}

export interface SiteChangeRow extends SitePreview {
  id: string;
  siteStatus: EdgeChange;
}

export interface EdgeEndpoints {
  source: SymbolRef;
  target: SymbolRef;
}

export interface EdgeChangeRow {
  changeId: string;
  change: EdgeChange;
  kind: EdgeKind;
  old: EdgeEndpoints | null;
  new: EdgeEndpoints | null;
  oldCount: number;
  newCount: number;
  preview: SitePreview;
  reason: UnknownReason | null;
}

export interface ProgramInterpretation {
  programId: string;
  resolution: Resolution;
  target: SymbolRef | null;
  candidates: SymbolRef[];
  reason: string | null;
  externalPackage: string | null;
  declarationLabel: string | null;
}

export interface SiteInterpretation {
  site: SiteRef;
  resolution: Resolution;
  reason: string | null;
  programObservations: ProgramInterpretation[];
}

export interface ObservationChangeRow {
  changeId: string;
  symbolChangeId: string;
  change: ObservationChange;
  old: SiteInterpretation | null;
  new: SiteInterpretation | null;
}

export interface ComparisonFilesResponse extends PairView {
  items: FileChangeRow[];
  nextCursor: string | null;
}

export interface ComparisonSymbolsResponse extends PairView {
  items: SymbolChangeRow[];
  nextCursor: string | null;
}

export interface ComparisonEdgesResponse extends PairView {
  items: EdgeChangeRow[];
  nextCursor: string | null;
}

export interface ComparisonSitesResponse extends PairView {
  changeId: string;
  items: SiteChangeRow[];
  nextCursor: string | null;
}

export interface ComparisonObservationsResponse extends PairView {
  items: ObservationChangeRow[];
  nextCursor: string | null;
}

export interface ImpactNode {
  id: string;
  side: ComparisonSide;
  depth: number;
  isDirectCaller: boolean;
  old: SymbolRef | null;
  new: SymbolRef | null;
  changes: SymbolChange[];
}

export interface ImpactEdge extends SiteChangeRow {
  source: string;
  target: string;
  side: ComparisonSide;
}

export interface ImpactResponse extends PairView {
  roots: string[];
  nodes: ImpactNode[];
  edges: ImpactEdge[];
  depth: number;
  truncated: boolean;
  truncationReasons: ("node_limit" | "edge_limit")[];
}

// --- Stage 3A: Deterministic Knowledge & Review Types ---

export type UnitKind = "entry" | "module" | "flow";
export type EvidenceRole = "direct_impl" | "contract" | "boundary" | "test";
export type AnchorKind = "symbol" | "site";
export type RecallFilter = "attention" | "stale" | "insufficient" | "unreviewed" | "valid" | "all";
export type EvidenceStatus = "valid" | "potentially_stale" | "insufficient_evidence";
export type ReviewBlock =
  | "not_current"
  | "claim_changed"
  | "baseline_changed"
  | "insufficient_evidence";
export type MappingStatus = "exact" | "aligned" | "deleted" | "ambiguous" | "unmapped";
export type EvidenceAvailability = "available" | "blocked";
export type RecallObjectKind = "symbol" | "edge" | "site" | "file" | "observation" | "evidence";

export interface KnowledgeEvidenceRef {
  snapshotId: string;
  evidenceId: string;
  anchorKind: AnchorKind;
  anchorId: string;
  path: string;
  range: SourceRange;
  availability: EvidenceAvailability;
}

export interface KnowledgeBindingInput {
  role: EvidenceRole;
  anchorKind: AnchorKind;
  anchorId: string;
  evidenceId: string;
}

export interface KnowledgeBinding {
  role: EvidenceRole;
  evidence: KnowledgeEvidenceRef;
}

export interface CreateUnitInput {
  title: string;
  kind: UnitKind;
  snapshotId: string;
  anchorSymbolId: string;
}

export interface EditUnitInput {
  title: string;
  expectedUnitRevision: number;
}

export interface CreateClaimInput {
  text: string;
  snapshotId: string;
  bindings: KnowledgeBindingInput[];
}

export interface EditClaimInput extends CreateClaimInput {
  expectedVersionId: string;
}

export interface KnowledgeUnit {
  unitId: string;
  repoId: string;
  unitRevision: number;
  kind: UnitKind;
  title: string;
  anchorSnapshotId: string;
  anchorSymbolId: string;
  createdAt: string;
  claimCount: number;
}

export interface KnowledgeUnitsResponse {
  items: KnowledgeUnit[];
}

export interface KnowledgeClaimVersion {
  claimVersionId: string;
  versionNo: number;
  parentVersionId: string | null;
  text: string;
  authoredSnapshotId: string;
  createdAt: string;
  bindings: KnowledgeBinding[];
}

export interface KnowledgeLatestReview {
  reviewId: string;
  claimVersionId: string;
  reviewedSnapshotId: string;
  reviewedCommit: string;
  reviewedAt: string;
}

export interface KnowledgeReviewRecord extends KnowledgeLatestReview {
  previousReviewId: string | null;
  repoGeneration: number;
  batchId: string;
  bindings: KnowledgeBinding[];
}

export interface KnowledgeClaim {
  claimId: string;
  claimRevision: number;
  currentVersion: KnowledgeClaimVersion;
  latestReview: KnowledgeLatestReview | null;
}

export interface KnowledgeUnitDetails extends KnowledgeUnit {
  claims: KnowledgeClaim[];
}

export interface KnowledgeVersionHistory extends KnowledgeClaimVersion {
  reviews: KnowledgeReviewRecord[];
}

export interface KnowledgeClaimHistoryResponse {
  claimId: string;
  items: KnowledgeVersionHistory[];
}

export interface MappedBinding {
  role: EvidenceRole;
  source: KnowledgeEvidenceRef;
  target: KnowledgeEvidenceRef | null;
  mappingStatus: MappingStatus;
}

export interface RecallReason {
  base: string;
  head: string;
  changeId: string | null;
  objectKind: RecallObjectKind;
  old: KnowledgeEvidenceRef | null;
  new: KnowledgeEvidenceRef | null;
  ruleVersion: number;
  ruleCode: string;
  role: EvidenceRole;
  claimVersionId: string;
  side: ComparisonSide;
  depth: number | null;
  impactAvailable: boolean;
  missingReason: string | null;
  unknownDimension: UnknownDimension | null;
}

export interface RecallItem {
  unitId: string;
  claimId: string;
  claimVersionId: string;
  currentVersionId: string;
  claimRevision: number;
  expectedReviewId: string | null;
  text: string;
  reviewState: "reviewed" | "unreviewed";
  latestReview: KnowledgeLatestReview | null;
  baselineSnapshotId: string;
  evidenceStatus: EvidenceStatus;
  reasons: RecallReason[];
  canReview: boolean;
  reviewBlockedReason: ReviewBlock | null;
  displayDigest: string;
  mappedBindings: MappedBinding[];
  semantic?: SemanticSummary | null;
}

export interface RecallCounts {
  total: number;
  valid: number;
  stale: number;
  insufficient: number;
  attention: number;
  unreviewed: number;
}

export interface RecallResponse {
  repoGeneration: number;
  targetSnapshotId: string;
  targetCommit: string;
  isCurrent: boolean;
  ruleVersion: number;
  excludedNoBaselineCount: number;
  counts: RecallCounts;
  items: RecallItem[];
}

export interface ReviewSelection {
  claimId: string;
  claimVersionId: string;
  claimRevision: number;
  expectedReviewId: string | null;
  baselineSnapshotId: string;
  displayDigest: string;
  targetEvidenceIds: string[];
}

export interface ReviewBatchInput {
  repoPath: string;
  targetSnapshotId: string;
  repoGeneration: number;
  requestId: string;
  items: ReviewSelection[];
}

export interface ReviewedClaim {
  claimId: string;
  claimVersionId: string;
  reviewId: string;
  baselineSnapshotId: string;
}

export interface ReviewResult {
  requestId: string;
  batchId: string;
  targetSnapshotId: string;
  repoGeneration: number;
  items: ReviewedClaim[];
}

export interface ReviewConflictDetails {
  conflictClaimIds: string[];
  reason: "not_current" | "generation_changed" | "claim_changed" | "digest_mismatch";
}

// --- Stage 3B: Controlled Semantic Review & Explanation Cards ---

export type SemanticPriority = "high" | "normal" | "low";
export type SemanticOverrideCode =
  | "contract_changed"
  | "edge_changed"
  | "unknown_dimension"
  | "incomplete_context"
  | "unsupported_low";
export type SemanticLimitationCode =
  | "missing_side"
  | "unresolved"
  | "conflict"
  | "unknown_dimension"
  | "excerpt_truncated"
  | "optional_omitted";
export type SemanticLocalReason =
  | "disabled"
  | "not_configured"
  | "no_change"
  | "not_in_baseline"
  | "insufficient_evidence"
  | "policy_blocked"
  | "insufficient_context";
export type SemanticFallbackReason =
  | "timeout"
  | "provider_auth"
  | "provider_error"
  | "rate_limited"
  | "refused"
  | "incomplete"
  | "invalid_output"
  | "invalid_citation"
  | "policy_blocked"
  | "interrupted";
export type SemanticRunStatus = "running" | "ready" | "fallback" | "superseded";

export interface SemanticClaimSubject {
  kind: "claim";
  unitId: string;
  claimId: string;
  claimVersionId: string;
  head: string;
  base?: string | null;
  displayDigest: string;
}

export interface SemanticEntrySubject {
  kind: "entry";
  snapshotId: string;
  symbolId: string;
}

export type SemanticSubject = SemanticClaimSubject | SemanticEntrySubject;

export interface SemanticConsentInput {
  previewId: string;
  contextDigest: string;
  consent: true;
}

export interface SemanticCitedEvidence extends KnowledgeEvidenceRef {
  evidenceKey: string;
  role: EvidenceRole;
  excerptRange: SourceRange | null;
}

export interface SemanticCitation {
  factId: string;
  factText: string;
  base: string;
  head: string;
  changeId: string | null;
  impactAvailable: boolean;
  old: SemanticCitedEvidence | null;
  new: SemanticCitedEvidence | null;
}

export interface SemanticFactSelection {
  factId: string;
  evidenceKeys: string[];
}

export interface SemanticExplanation {
  text: string;
  factIds: string[];
}

export interface SemanticCard {
  facts: SemanticFactSelection[];
  interpretation: SemanticExplanation;
  priorityReason: SemanticExplanation | null;
  unknowns: string[];
  suggestedPriority: SemanticPriority | null;
  effectivePriority: SemanticPriority | null;
  priorityOverrideReason: SemanticOverrideCode | null;
  coreLimitations: SemanticLimitationCode[];
}

export interface SemanticBudget {
  maxExcerpts: number;
  maxExcerptBytes: number;
  maxRequestBytes: number;
  maxOutputTokens: number;
  timeoutSeconds: number;
  dailyLimit: number | null;
  maxConcurrent: number;
}

export interface SemanticOutbound {
  bodyText: string;
  byteLength: number;
}

export interface SemanticPreviewResponse {
  subject: SemanticSubject;
  disposition: "ready" | "local_only";
  reason: SemanticLocalReason | null;
  message: string | null;
  previewId: string | null;
  expiresAt: string | null;
  contextDigest: string | null;
  provider: string;
  model: string;
  outbound: SemanticOutbound | null;
  citations: SemanticCitation[];
  omittedCount: number;
  budget: SemanticBudget;
  existingRunId: string | null;
  validationDetail?: string | null;
}

export interface SemanticRunAccepted {
  runId: string;
  status: SemanticRunStatus;
}

export interface SemanticUsage {
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface SemanticTrace {
  provider: string;
  model: string;
  responseModel: string | null;
  templateVersion: string;
  templateHash: string;
  policyVersion: string;
  policyHash: string;
  selectionVersion: string;
  schemaVersion: string;
  schemaHash: string;
  budget: SemanticBudget;
  requestBytes: number;
  startedAt: string;
  finishedAt: string | null;
  usage: SemanticUsage;
  durationMs: number | null;
  validationDetail?: string | null;
}

export interface SemanticRunDetail extends SemanticRunAccepted {
  subject: SemanticSubject;
  contextDigest: string;
  trace: SemanticTrace;
  card: SemanticCard | null;
  citations: SemanticCitation[];
  fallbackReason: SemanticFallbackReason | null;
}

export interface SemanticSummary extends SemanticRunAccepted {
  contextDigest: string;
  suggestedPriority: SemanticPriority | null;
  effectivePriority: SemanticPriority | null;
  fallbackReason: SemanticFallbackReason | null;
}

// --- Stage 3C: Bounded Read-Only Investigations & Candidate Projection ---

export type InvestigationMode = "explore" | "explain_changes" | "review_knowledge";
export type InvestigationSide = "old" | "new";
export type InvestigationPhase = "explore" | "final";
export type InvestigationDiagnosticCode =
  | "output_truncated"
  | "invalid_envelope"
  | "unknown_tool"
  | "invalid_call_id"
  | "invalid_tool_count"
  | "tool_arg_invalid"
  | "report_schema_invalid"
  | "out_of_scope"
  | "invalid_citation"
  | "policy_blocked"
  | "usage_unknown"
  | "timeout"
  | "cancelled"
  | "interrupted"
  | "budget_exhausted"
  | "daily_limit"
  | "evaluation_day"
  | "resource_limit"
  | "insufficient_context"
  | "insufficient_evidence"
  | "no_change"
  | "no_progress"
  | "superseded"
  | "internal_error"
  | "provider_error";
export type InvestigationRunStatus =
  | "running"
  | "ready"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "superseded";
export type InvestigationEventName =
  | "started"
  | "model_sent"
  | "tool_finished"
  | "evidence_added"
  | "terminal";
export type InvestigationUnadoptableReason =
  | "run_incomplete"
  | "report_unavailable"
  | "target_binding_missing"
  | "invalid_binding"
  | "policy_blocked"
  | "invalid_text";
export type InvestigationSupersededReason =
  | "policy_changed"
  | "target_snapshot_changed"
  | "subject_changed"
  | "review_changed"
  | "binding_changed";

export interface InvestigationExploreSubject {
  snapshotId: string;
  symbolId: string;
}

export interface InvestigationChangesSubject {
  base: string;
  head: string;
  changeId?: string | null;
  symbolId?: string | null;
}

export interface InvestigationReviewSubject {
  base: string;
  head: string;
  unitId: string;
  claimId: string;
  claimVersionId: string;
  displayDigest: string;
}

export type InvestigationModeSubject =
  | InvestigationExploreSubject
  | InvestigationChangesSubject
  | InvestigationReviewSubject;

export interface InvestigationPreviewInput {
  mode: InvestigationMode;
  question: string;
  modeSubject: InvestigationModeSubject;
  packageIds?: string[];
  maxTurns?: number;
}

export interface InvestigationLimits {
  version?: string;
  maxTurns: number;
  maxTools: number;
  maxHops: number;
  maxExcerpts: number;
  maxExcerptBytes: number;
  maxRequestBytes: number;
  maxTotalBytes: number;
  maxOutputTokens: number;
  exploreMaxOutputTokens?: number;
  finalMaxOutputTokens?: number;
  tokenStop: number;
  turnSeconds: number;
  runSeconds: number;
  dailyLimit: number | null;
  selectedExcerptBytes: number;
}

export interface InvestigationAnchorRef extends KnowledgeEvidenceRef {
  factId: string;
  side: InvestigationSide;
  role: EvidenceRole;
}

export interface InvestigationScope {
  changeId: string | null;
  impactAvailable: boolean;
  mode: InvestigationMode;
  modeSubject: Record<string, unknown>;
  questionDigest: string;
  anchors: InvestigationAnchorRef[];
  base: string;
  head: string;
  fingerprints: Record<string, string>;
  packageIds: string[];
  maxTurns: number;
  guard: unknown;
  policyHash: string;
  provider: string;
  tools: string[];
  limits: InvestigationLimits;
  templateVersion: string;
  reportVersion: string;
  policyVersion: string;
  wireVersion?: string;
  templateHash: string;
  schemaHash: string;
  wireSchemaHash?: string;
  model: string;
  categories: string[];
}

export interface InvestigationPreviewResponse extends InvestigationScope {
  question: string;
  previewId: string;
  scopeDigest: string;
  expiresAt: string;
  localOnlyReason: string | null;
  historyMetered: boolean;
}

export interface InvestigationStartInput {
  previewId: string;
  scopeDigest: string;
  requestId: string;
  consent: true;
}

export interface InvestigationStartAccepted {
  runId: string;
  status: InvestigationRunStatus;
  eventsUrl: string;
}

export interface InvestigationEventPayload {
  runId: string;
  seq: number;
  step: number;
  status: InvestigationRunStatus;
  phase?: InvestigationPhase;
  tool?: string;
  executed?: boolean;
  correctionUsed?: boolean;
  correctionStep?: number;
  diagnosticCode?: string | null;
  evidenceKey?: string;
  usage?: {
    requestBytes?: number;
  };
  reason?: string | null;
  provider?: string;
}

export interface InvestigationStreamEvent {
  id: number;
  event: InvestigationEventName | string;
  data: InvestigationEventPayload;
}

export interface InvestigationReportRef {
  evidenceKey: string;
  side: InvestigationSide;
  ledger: string;
}

export interface InvestigationStatement {
  text: string;
  side: ComparisonSide;
  references: InvestigationReportRef[];
}

export interface InvestigationReportBinding extends InvestigationReportRef {
  role: EvidenceRole;
}

export interface InvestigationReportCandidate {
  id: string;
  text: string;
  bindings: InvestigationReportBinding[];
  adoptable: boolean;
  unadoptableReason: "policy_blocked" | "target_binding_missing" | "invalid_binding" | null;
}

export interface InvestigationReport {
  facts: InvestigationStatement[];
  interpretations: InvestigationStatement[];
  unknowns: string[];
  candidates: InvestigationReportCandidate[];
}

export interface InvestigationCitedEvidence extends KnowledgeEvidenceRef {
  evidenceKey: string | null;
  side: InvestigationSide;
  role: EvidenceRole;
  excerptRange: SourceRange | null;
  deliveredTurn?: number | null;
}

export interface InvestigationCitation {
  factId: string;
  factText: string;
  base: string;
  head: string;
  changeId: string | null;
  impactAvailable: boolean;
  old: InvestigationCitedEvidence | null;
  new: InvestigationCitedEvidence | null;
}

export interface InvestigationUsage {
  calls: number;
  requestBytes: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface InvestigationDetail {
  runId: string;
  status: InvestigationRunStatus;
  reason: string | null;
  diagnosticCode?: string | null;
  scope: InvestigationScope;
  usage: InvestigationUsage;
  eventCursor: number | null;
  evidence: InvestigationCitation[];
  report: InvestigationReport | null;
}

export interface InvestigationCandidateBinding extends KnowledgeEvidenceRef {
  role: EvidenceRole;
  evidenceKey: string;
  excerptRange: SourceRange;
  line: number;
}

export interface InvestigationSuggestedUnit {
  unitId: string;
  title: string;
  claimCount: number;
}

export interface InvestigationCandidateDraftBase {
  candidateId: string;
  adoptable: true;
  unadoptableReason: null;
  snapshotId: string;
  text: string;
  bindings: InvestigationCandidateBinding[];
}

export interface InvestigationCandidateDraftEdit extends InvestigationCandidateDraftBase {
  suggestedAction: "edit_claim";
  unitId: string;
  claimId: string;
  expectedVersionId: string;
}

export interface InvestigationCandidateDraftCreate extends InvestigationCandidateDraftBase {
  suggestedAction: "create_claim";
  suggestedAnchorSymbolId: string;
  suggestedUnits: InvestigationSuggestedUnit[];
}

export interface InvestigationCandidateUnavailable {
  candidateId: string;
  adoptable: false;
  unadoptableReason: InvestigationUnadoptableReason;
}

export type InvestigationCandidateProjection =
  | InvestigationCandidateDraftEdit
  | InvestigationCandidateDraftCreate
  | InvestigationCandidateUnavailable;

// --- AI Settings ---

export type AiApiKeySource = "config" | "env" | "none";

export interface AiSettingsResponse {
  semanticEnabled: boolean;
  investigationsEnabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeySource: AiApiKeySource;
  maskedApiKey: string | null;
  llmSdkInstalled: boolean;
  dailyLimit: number | null;
}

export interface UpdateAiSettingsRequest {
  semanticEnabled?: boolean;
  investigationsEnabled?: boolean;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}
