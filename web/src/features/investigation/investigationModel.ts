import type {
  InvestigationCandidateBinding,
  InvestigationCandidateProjection,
  InvestigationChangesSubject,
  InvestigationCitation,
  InvestigationCitedEvidence,
  InvestigationDetail,
  InvestigationEventPayload,
  InvestigationExploreSubject,
  InvestigationLimits,
  InvestigationMode,
  InvestigationPhase,
  InvestigationPreviewResponse,
  InvestigationReviewSubject,
  InvestigationRunStatus,
  InvestigationSide,
  InvestigationStartAccepted,
  InvestigationStreamEvent,
  InvestigationSuggestedUnit,
  InvestigationSupersededReason,
  InvestigationUnadoptableReason,
  KnowledgeBindingInput,
} from "../../api/types.ts";
import type { DiffSideTarget, DiffTarget } from "../changes/changesModel.ts";
import type { DraftBinding, ImpactJumpTarget } from "../knowledge/knowledgeModel.ts";
import { formatPolicyDiagnostic } from "../semantic/semanticModel.ts";

export type InvestigationLaunchTarget =
  | {
      mode: "explore";
      label: string;
      subtitle: string;
      defaultQuestion: string;
      modeSubject: InvestigationExploreSubject;
      targetKey: string;
    }
  | {
      mode: "explain_changes";
      label: string;
      subtitle: string;
      defaultQuestion: string;
      modeSubject: InvestigationChangesSubject;
      targetKey: string;
    }
  | {
      mode: "review_knowledge";
      label: string;
      subtitle: string;
      defaultQuestion: string;
      modeSubject: InvestigationReviewSubject;
      targetKey: string;
    };

export function buildDefaultInvestigationQuestion(mode: InvestigationMode): string {
  switch (mode) {
    case "explore":
      return "核实该符号的定义、直接调用关系与源码证据，能从源码确认什么？";
    case "explain_changes":
      return "这次变更涉及哪些声明和调用点变化，能从源码确认什么？";
    case "review_knowledge":
      return "核实该知识主张在当前版本下的实现与边界变化，能从源码确认什么？";
  }
}

export const INVESTIGATION_TURN_OPTIONS = [2, 3, 4, 5] as const;
export const DEFAULT_INVESTIGATION_MAX_TURNS = 4;

export interface ResolvedOutputTokenLimits {
  exploreMaxOutputTokens: number;
  finalMaxOutputTokens: number;
}

/** Resolves explore/final output token limits, falling back to the run's own maxOutputTokens for v1 details. */
export function resolveOutputTokenLimits(
  limits: Pick<InvestigationLimits, "maxOutputTokens" | "exploreMaxOutputTokens" | "finalMaxOutputTokens">,
): ResolvedOutputTokenLimits {
  return {
    exploreMaxOutputTokens: limits.exploreMaxOutputTokens ?? limits.maxOutputTokens,
    finalMaxOutputTokens: limits.finalMaxOutputTokens ?? limits.maxOutputTokens,
  };
}

export function isTerminalInvestigationStatus(status: InvestigationRunStatus): boolean {
  return status !== "running";
}

// --- In-memory Investigation Session State Machine (previewId/scopeDigest never leave memory) ---

export interface InvestigationSessionState {
  targetKey: string | null;
  previewEpoch: number;
  preview: InvestigationPreviewResponse | null;
  activeRunId: string | null;
  eventsUrl: string | null;
  streamActive: boolean;
  events: InvestigationStreamEvent[];
  detail: InvestigationDetail | null;
  terminalReceived: boolean;
}

export function createInitialInvestigationSession(
  targetKey: string | null = null,
): InvestigationSessionState {
  return {
    targetKey,
    previewEpoch: 0,
    preview: null,
    activeRunId: null,
    eventsUrl: null,
    streamActive: false,
    events: [],
    detail: null,
    terminalReceived: false,
  };
}

/** Immediately destroys previewId & scopeDigest and advances previewEpoch to drop late responses. */
export function clearPreviewTicket(
  state: InvestigationSessionState,
  nextEpoch = state.previewEpoch + 1,
): InvestigationSessionState {
  return { ...state, preview: null, previewEpoch: nextEpoch };
}

/** Resets preview, run, SSE stream, and detail when closing or switching target object. */
export function resetSessionForTarget(
  nextTargetKey: string | null,
): InvestigationSessionState {
  return createInitialInvestigationSession(nextTargetKey);
}

/** Restores a previously started run after page reload without retaining any preview ticket. */
export function restoreInvestigationRun(
  targetKey: string,
  runId: string,
): InvestigationSessionState {
  return {
    ...createInitialInvestigationSession(targetKey),
    activeRunId: runId,
  };
}

/** Stores preview strictly when targetKey and previewEpoch still match (drops late responses). */
export function applyPreviewResponse(
  state: InvestigationSessionState,
  expectedTargetKey: string,
  preview: InvestigationPreviewResponse,
  expectedPreviewEpoch?: number,
): InvestigationSessionState {
  if (state.targetKey !== expectedTargetKey) {
    return state;
  }
  if (expectedPreviewEpoch !== undefined && state.previewEpoch !== expectedPreviewEpoch) {
    return state;
  }
  return {
    ...state,
    preview,
  };
}

/**
 * Transitions into an active run after POST /investigations succeeds.
 * Immediately clears preview (destroying previewId & scopeDigest).
 */
export function applyRunStarted(
  state: InvestigationSessionState,
  expectedTargetKey: string,
  accepted: InvestigationStartAccepted,
): InvestigationSessionState {
  if (state.targetKey !== expectedTargetKey) {
    return state;
  }
  const terminal = isTerminalInvestigationStatus(accepted.status);
  return {
    ...state,
    preview: null,
    previewEpoch: state.previewEpoch + 1,
    activeRunId: accepted.runId,
    eventsUrl: accepted.eventsUrl,
    streamActive: !terminal,
    events: [],
    detail: null,
    terminalReceived: terminal,
  };
}

/** Appends a deduplicated SSE event for the active run; marks stream closed on terminal. */
export function applyStreamEvent(
  state: InvestigationSessionState,
  expectedRunId: string,
  incoming: InvestigationStreamEvent,
): InvestigationSessionState {
  if (state.activeRunId !== expectedRunId) {
    return state;
  }
  const exists = state.events.some((ev) => ev.id === incoming.id);
  const events = exists
    ? state.events
    : [...state.events, incoming].sort((a, b) => a.id - b.id);
  const isTerminal =
    incoming.event === "terminal" || isTerminalInvestigationStatus(incoming.data.status);
  return {
    ...state,
    events,
    streamActive: isTerminal ? false : state.streamActive,
    terminalReceived: state.terminalReceived || isTerminal,
  };
}

/** Stores GET /investigations/{runId} detail strictly when activeRunId still matches. */
export function applyDetailResponse(
  state: InvestigationSessionState,
  expectedRunId: string,
  detail: InvestigationDetail,
): InvestigationSessionState {
  if (state.activeRunId !== expectedRunId) {
    return state;
  }
  const terminal = isTerminalInvestigationStatus(detail.status);
  return {
    ...state,
    detail,
    streamActive: terminal ? false : state.streamActive,
    terminalReceived: state.terminalReceived || terminal,
  };
}

// --- EventSource SSE Subscription Controller ---

export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void;
  onerror: ((event: Event) => void) | null;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export const INVESTIGATION_EVENT_NAMES = [
  "started",
  "model_sent",
  "tool_finished",
  "evidence_added",
  "terminal",
] as const;

export interface InvestigationStreamCallbacks {
  onEvent: (event: InvestigationStreamEvent) => void;
  onTerminal: (event: InvestigationStreamEvent) => void;
  onClosedOrError: () => void;
}

const EVENT_SOURCE_CLOSED = 2;

export function connectInvestigationEvents(
  eventsUrl: string,
  callbacks: InvestigationStreamCallbacks,
  factory?: EventSourceFactory,
): { close: () => void } {
  const create =
    factory ??
    ((url: string): EventSourceLike => {
      return new EventSource(url);
    });
  const source = create(eventsUrl);
  let closed = false;

  const dispose = () => {
    if (closed) return;
    closed = true;
    for (const [name, fn] of listeners) {
      source.removeEventListener(name, fn);
    }
    source.onerror = null;
    source.close();
  };

  const listeners: Array<[string, (event: MessageEvent) => void]> = [];

  for (const name of INVESTIGATION_EVENT_NAMES) {
    const handler = (raw: MessageEvent) => {
      if (closed) return;
      let parsed: InvestigationEventPayload | null = null;
      try {
        parsed = JSON.parse(String(raw.data)) as InvestigationEventPayload;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const id =
        typeof raw.lastEventId === "string" && /^\d+$/.test(raw.lastEventId)
          ? Number(raw.lastEventId)
          : parsed.seq;
      const ev: InvestigationStreamEvent = {
        id,
        event: name,
        data: parsed,
      };
      callbacks.onEvent(ev);
      if (name === "terminal" || isTerminalInvestigationStatus(parsed.status)) {
        dispose();
        callbacks.onTerminal(ev);
      }
    };
    listeners.push([name, handler]);
    source.addEventListener(name, handler);
  }

  source.onerror = () => {
    if (closed) return;
    // Server returns 204 when cursor already reached terminal, or 409 on resync.
    if (source.readyState === EVENT_SOURCE_CLOSED) {
      dispose();
      callbacks.onClosedOrError();
    }
  };

  return { close: dispose };
}

// --- Evidence Lookup & Jump Helpers ---

export interface ResolvedInvestigationEvidence {
  citation: InvestigationCitation;
  clickedSide: InvestigationSide | null;
  primaryRef: InvestigationCitedEvidence | null;
}

export function findCitationForEvidenceKey(
  evidenceList: InvestigationCitation[],
  evidenceKey: string,
  side?: InvestigationSide,
): ResolvedInvestigationEvidence | null {
  for (const cit of evidenceList) {
    if (side === "old" && cit.old?.evidenceKey === evidenceKey) {
      return { citation: cit, clickedSide: "old", primaryRef: cit.old };
    }
    if (side === "new" && cit.new?.evidenceKey === evidenceKey) {
      return { citation: cit, clickedSide: "new", primaryRef: cit.new };
    }
    if (!side) {
      if (cit.new?.evidenceKey === evidenceKey) {
        return { citation: cit, clickedSide: "new", primaryRef: cit.new };
      }
      if (cit.old?.evidenceKey === evidenceKey) {
        return { citation: cit, clickedSide: "old", primaryRef: cit.old };
      }
    }
  }
  return null;
}

/**
 * Picks the best side to display in single-side Explore SourcePanel:
 * prefers the clicked side if readable, then the other readable side, then falls back to blocked ref
 * so SourcePanel can render the existing 409 restricted card.
 */
export function pickSingleSideInvestigationRef(
  citation: InvestigationCitation,
  clickedSide: InvestigationSide | null,
): InvestigationCitedEvidence | null {
  const ordered: Array<InvestigationCitedEvidence | null> =
    clickedSide === "old" ? [citation.old, citation.new] : [citation.new, citation.old];
  const readable = ordered.find((item) => item && item.availability === "available");
  if (readable) return readable;
  return ordered.find((item) => item !== null) ?? null;
}

function investigationCitedToDiffSide(
  cited: InvestigationCitedEvidence,
  label: string,
): DiffSideTarget {
  const effectiveRange = cited.excerptRange ?? cited.range;
  const keyTag = cited.evidenceKey ? `[${cited.evidenceKey}] ` : "";
  return {
    snapshotId: cited.snapshotId,
    evidenceId: cited.availability === "blocked" ? null : cited.evidenceId,
    path: cited.path,
    range: effectiveRange,
    highlightRange: cited.excerptRange,
    label: `${keyTag}${label} (${cited.path}:${effectiveRange.startLineNumber})`,
  };
}

export function diffTargetFromInvestigationCitation(
  citation: InvestigationCitation,
  clickedSide?: InvestigationSide | null,
): DiffTarget {
  const keyLabel =
    (clickedSide === "old" ? citation.old?.evidenceKey : citation.new?.evidenceKey) ??
    citation.new?.evidenceKey ??
    citation.old?.evidenceKey ??
    citation.factId;
  return {
    kind: "evidence",
    title: citation.factText || `调查证据 ${keyLabel}`,
    subtitle: `${keyLabel} · ${citation.base === citation.head ? "单快照调查证据" : "双侧调查证据"}`,
    old: citation.old ? investigationCitedToDiffSide(citation.old, keyLabel) : null,
    new: citation.new ? investigationCitedToDiffSide(citation.new, keyLabel) : null,
  };
}

export function impactJumpFromInvestigationCitation(
  citation: InvestigationCitation,
): ImpactJumpTarget | null {
  if (!citation.impactAvailable || !citation.changeId) {
    return null;
  }
  return {
    base: citation.base,
    head: citation.head,
    changeId: citation.changeId,
  };
}

// --- Candidate Real-Time Projection & Draft Prefill ---

export type SuggestedUnitMode = "preselected" | "choose" | "create_unit";

export function resolveSuggestedUnitMode(
  suggestedUnits: InvestigationSuggestedUnit[],
): { mode: SuggestedUnitMode; preselectedUnitId: string | null } {
  if (suggestedUnits.length === 1) {
    return { mode: "preselected", preselectedUnitId: suggestedUnits[0].unitId };
  }
  if (suggestedUnits.length > 1) {
    return { mode: "choose", preselectedUnitId: null };
  }
  return { mode: "create_unit", preselectedUnitId: null };
}

export function candidateBindingsToDraftBindings(
  bindings: InvestigationCandidateBinding[],
): DraftBinding[] {
  return bindings.map((b) => ({
    role: b.role,
    anchorKind: b.anchorKind,
    anchorId: b.anchorId,
    evidenceId: b.evidenceId,
    path: b.path,
    line: b.line ?? b.excerptRange?.startLineNumber ?? b.range.startLineNumber,
    availability: b.availability,
  }));
}

/** Strips any UI/projection metadata so explicit 3A saves send ONLY role/evidenceId/anchorKind/anchorId. */
export function toKnowledgeBindingInputs(bindings: DraftBinding[]): KnowledgeBindingInput[] {
  return bindings.map((b) => ({
    role: b.role,
    evidenceId: b.evidenceId,
    anchorKind: b.anchorKind,
    anchorId: b.anchorId,
  }));
}

export interface AdoptedEditClaimDraft {
  kind: "edit_claim";
  candidateId: string;
  snapshotId: string;
  text: string;
  bindings: DraftBinding[];
  unitId: string;
  claimId: string;
  expectedVersionId: string;
}

export interface AdoptedCreateClaimDraft {
  kind: "create_claim";
  candidateId: string;
  snapshotId: string;
  text: string;
  bindings: DraftBinding[];
  suggestedAnchorSymbolId: string;
  suggestedUnits: InvestigationSuggestedUnit[];
  unitSelectionMode: SuggestedUnitMode;
  preselectedUnitId: string | null;
}

export type InvestigationAdoptedDraft = AdoptedEditClaimDraft | AdoptedCreateClaimDraft;

export type CandidateProjectionOutcome =
  | { kind: "adopted"; draft: InvestigationAdoptedDraft }
  | { kind: "unadoptable"; candidateId: string; reason: InvestigationUnadoptableReason; message: string }
  | { kind: "superseded"; candidateId: string; reason: string; message: string }
  | { kind: "error"; candidateId: string; code: string; message: string };

export function interpretCandidateProjection(
  projection: InvestigationCandidateProjection,
): CandidateProjectionOutcome {
  if (!projection.adoptable) {
    return {
      kind: "unadoptable",
      candidateId: projection.candidateId,
      reason: projection.unadoptableReason,
      message: formatUnadoptableReason(projection.unadoptableReason),
    };
  }
  const draftBindings = candidateBindingsToDraftBindings(projection.bindings);
  if (projection.suggestedAction === "edit_claim") {
    return {
      kind: "adopted",
      draft: {
        kind: "edit_claim",
        candidateId: projection.candidateId,
        snapshotId: projection.snapshotId,
        text: projection.text,
        bindings: draftBindings,
        unitId: projection.unitId,
        claimId: projection.claimId,
        expectedVersionId: projection.expectedVersionId,
      },
    };
  }
  const unitPlan = resolveSuggestedUnitMode(projection.suggestedUnits);
  return {
    kind: "adopted",
    draft: {
      kind: "create_claim",
      candidateId: projection.candidateId,
      snapshotId: projection.snapshotId,
      text: projection.text,
      bindings: draftBindings,
      suggestedAnchorSymbolId: projection.suggestedAnchorSymbolId,
      suggestedUnits: projection.suggestedUnits,
      unitSelectionMode: unitPlan.mode,
      preselectedUnitId: unitPlan.preselectedUnitId,
    },
  };
}

export function interpretCandidateError(
  candidateId: string,
  error: { status?: number; code?: string; message?: string; body?: { details?: { reason?: string } } },
): CandidateProjectionOutcome {
  if (error.status === 409 && error.code === "SUPERSEDED") {
    const reason = error.body?.details?.reason ?? "subject_changed";
    return {
      kind: "superseded",
      candidateId,
      reason,
      message: formatSupersededReason(reason),
    };
  }
  return {
    kind: "error",
    candidateId,
    code: error.code ?? "ERROR",
    message: error.message || "读取候选投影失败",
  };
}

/** Counts actually executed tools (excludes rejected tool_finished events with executed=false). */
export function countExecutedTools(events: readonly InvestigationStreamEvent[]): number {
  let count = 0;
  for (const ev of events) {
    if (ev.event === "tool_finished" && ev.data.executed !== false) {
      count += 1;
    }
  }
  return count;
}

/**
 * Resolves the authoritative terminal diagnosticCode:
 * uses GET /investigations/{runId} top-level diagnosticCode once loaded (preserving consistency after refresh),
 * and falls back to the SSE terminal event before detail arrives.
 */
export function resolveTerminalDiagnosticCode(
  detail: InvestigationDetail | null,
  events: readonly InvestigationStreamEvent[],
): string | null {
  if (detail) {
    return detail.diagnosticCode ?? null;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].event === "terminal") {
      return events[i].data.diagnosticCode ?? null;
    }
  }
  return null;
}

export function formatInvestigationPhase(phase?: InvestigationPhase | string | null): string {
  if (phase === "explore") return "探索";
  if (phase === "final") return "终态";
  return "";
}

export function formatToolRejectedLabel(diagnosticCode?: string | null): string {
  switch (diagnosticCode) {
    case "tool_arg_invalid":
      return "参数被拒";
    case "invalid_tool_count":
      return "每轮限一个工具";
    default:
      return diagnosticCode ? formatInvestigationDiagnostic(diagnosticCode) : "调用被拒";
  }
}

export function formatInvestigationDiagnostic(code: string | null | undefined): string {
  if (!code) return "";
  const policyText = formatPolicyDiagnostic(code);
  if (policyText) return policyText;
  switch (code) {
    case "output_truncated":
      return "模型输出达到单轮上限并截断（output_truncated），已保留本地核验证据";
    case "invalid_envelope":
      return "供方响应信封结构不合法（invalid_envelope）";
    case "unknown_tool":
      return "模型调用了未注册工具（unknown_tool）";
    case "invalid_call_id":
      return "工具调用 ID 无效或重复（invalid_call_id）";
    case "invalid_tool_count":
      return "每轮限一个工具（invalid_tool_count）";
    case "tool_arg_invalid":
      return "参数被拒（tool_arg_invalid）";
    case "report_schema_invalid":
      return "终态报告未通过 Schema 校验（report_schema_invalid）";
    case "out_of_scope":
      return "引用或参数超出授权范围（out_of_scope）";
    case "invalid_citation":
      return "报告引用未通过账本或短码归属校验（invalid_citation）";
    case "policy_blocked":
      return "内容命中安全披露策略被阻断（policy_blocked）";
    case "usage_unknown":
      return "供方未回报有效用量统计，已停止后续派发（usage_unknown）";
    case "timeout":
      return "调查达到单轮或总运行超时上限（timeout）";
    case "cancelled":
      return "已由用户显式取消（cancelled），本地已核验证据仍可浏览";
    case "interrupted":
      return "后台运行因服务重启或关闭中断（interrupted）";
    case "budget_exhausted":
      return "已达本次请求字节、输出上限或累计 Token 止损线（budget_exhausted）";
    case "daily_limit":
      return "当日 UTC 共享外发配额已耗尽（daily_limit）";
    case "evaluation_day":
      return "运行跨越 UTC 日期边界已停止（evaluation_day）";
    case "resource_limit":
      return "当前进程内存接近上限，已暂停重型图查询（resource_limit）";
    case "insufficient_context":
      return "上下文预算不足以构造安全请求（insufficient_context）";
    case "insufficient_evidence":
      return "必要初始锚点证据缺失或受限（insufficient_evidence）";
    case "no_change":
      return "当前对象在所选版本对内无须模型调查的确定性变化（no_change）";
    case "no_progress":
      return "工具查询连续空转无新进展（no_progress）";
    case "superseded":
      return "目标快照、主张版本或策略已变化（superseded）";
    case "internal_error":
      return "Core 内部运行异常（internal_error）";
    case "provider_error":
      return "模型供方通道返回错误（provider_error）";
    default:
      return code ? `诊断子码：${code}` : "";
  }
}

export function formatInvestigationEventSummary(ev: InvestigationStreamEvent): string {
  const parts: string[] = [`#${ev.id} ${ev.event}`];
  if (ev.data.step > 0) {
    parts.push(`step ${ev.data.step}`);
  }
  const phaseLabel = formatInvestigationPhase(ev.data.phase);
  if (phaseLabel) {
    parts.push(phaseLabel);
  }
  if (ev.event === "model_sent" && ev.data.correctionUsed) {
    parts.push(
      ev.data.correctionStep !== undefined
        ? `纠正第 ${ev.data.correctionStep} 轮`
        : "纠正派发",
    );
  }
  if (ev.event === "tool_finished" && ev.data.executed === false) {
    if (ev.data.tool) {
      parts.push(ev.data.tool);
    }
    const rejectLabel = formatToolRejectedLabel(ev.data.diagnosticCode);
    parts.push(
      ev.data.diagnosticCode && !rejectLabel.includes(ev.data.diagnosticCode)
        ? `${rejectLabel} (${ev.data.diagnosticCode})`
        : rejectLabel,
    );
    parts.push("不计工具数");
  } else if (ev.data.tool) {
    parts.push(ev.data.tool);
  }
  if (ev.event === "evidence_added" && ev.data.evidenceKey) {
    parts.push(ev.data.evidenceKey);
  }
  if (ev.event === "terminal") {
    if (ev.data.reason) {
      parts.push(ev.data.reason);
    }
    if (ev.data.diagnosticCode) {
      const policyText = formatPolicyDiagnostic(ev.data.diagnosticCode);
      parts.push(policyText ? `[${policyText}]` : `[${ev.data.diagnosticCode}]`);
    }
  } else if (ev.data.reason) {
    parts.push(`(${ev.data.reason})`);
  }
  return parts.join(" · ");
}

// --- Human-Readable Labels & Formatters ---

export function formatInvestigationMode(mode: InvestigationMode): string {
  switch (mode) {
    case "explore":
      return "Explore · 单快照调查";
    case "explain_changes":
      return "Changes · 变更调查";
    case "review_knowledge":
      return "Knowledge · 主张复核调查";
  }
}

export function formatInvestigationStatus(status: InvestigationRunStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "ready":
      return "已完成";
    case "partial":
      return "部分结果";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "已中断";
    case "superseded":
      return "已过时";
  }
}

export function formatInvestigationReason(reason: string | null | undefined): string {
  switch (reason) {
    case "local_only":
      return "当前未启用 AI 调查或未配置凭据，仅使用本机模式运行";
    case "no_change":
      return "当前对象在所选版本对内无须模型调查的确定性变化（派发 0 次）";
    case "insufficient_evidence":
      return "必要初始锚点证据缺失或受限，未执行模型派发";
    case "cancelled":
      return "已由用户显式取消；已核实的本地证据仍可浏览";
    case "timeout":
      return "调查达到单轮或总时限，已保留已核实的本地证据";
    case "superseded":
      return "目标快照、主张版本或策略已变化，旧调查结果已作废";
    case "budget_exhausted":
      return "已达本次请求字节或 Token 预算上限，已返回本地部分证据";
    case "policy_blocked":
      return "内容命中安全披露拦截策略，已中止或降级";
    case "invalid_output":
      return "模型输出未通过结构校验，结果已降级";
    case "invalid_citation":
      return "报告引用未通过账本归属校验，生成结果已降级，本地账本仍可核对";
    case "no_progress":
      return "工具查询连续空转无新进展，已提前收口";
    case "usage_unknown":
      return "供方未回报用量统计，已停止后续派发";
    case "provider_error":
      return "模型供方返回错误，已保留本地已登记证据";
    case "interrupted":
      return "后台运行因服务重启或关闭中断";
    default:
      return reason ? `原因：${reason}` : "";
  }
}

export function formatUnadoptableReason(reason: InvestigationUnadoptableReason | string): string {
  switch (reason) {
    case "run_incomplete":
      return "调查尚未结束（run_incomplete），暂不可预填草稿。";
    case "report_unavailable":
      return "本次调查未生成可用报告（report_unavailable），不可预填。";
    case "target_binding_missing":
      return "该候选缺少目标（head）快照上的可读绑定（target_binding_missing），仅旧侧事实不能直接写入目标版本主张。";
    case "invalid_binding":
      return "候选绑定不符合 3A 角色与锚点约束（invalid_binding），禁止预填。";
    case "policy_blocked":
      return "候选正文命中隐私或敏感内容策略（policy_blocked），禁止预填。";
    case "invalid_text":
      return "候选正文超出 3A 长度或纯文本限制（invalid_text），禁止预填。";
    default:
      return `该候选当前不可采纳（${reason}），禁止预填。`;
  }
}

export function formatSupersededReason(reason: InvestigationSupersededReason | string): string {
  switch (reason) {
    case "policy_changed":
      return "披露策略或模板指纹已变更（policy_changed），请重新发起调查。";
    case "target_snapshot_changed":
      return "仓库当前正式快照已更新（target_snapshot_changed），请基于最新快照重新调查。";
    case "subject_changed":
      return "调查主体、运行状态或版本指纹已变化（subject_changed），请重新发起调查。";
    case "review_changed":
      return "原主张版本、个人审阅基线或 3A 展示摘要已更新（review_changed），请重新发起调查。";
    case "binding_changed":
      return "已登记的源码绑定、可读区间或摘录指纹已失效（binding_changed），请重新发起调查。";
    default:
      return `候选已过期（${reason}），请重新发起调查。`;
  }
}

export function formatInvestigationTool(tool: string): string {
  switch (tool) {
    case "search_symbols":
      return "search_symbols（搜索符号）";
    case "inspect_symbol":
      return "inspect_symbol（查看声明/契约/测试）";
    case "traverse_graph":
      return "traverse_graph（沿确定边遍历）";
    case "inspect_change":
      return "inspect_change（查看变更摘要/站点/影响）";
    case "inspect_claim":
      return "inspect_claim（查看预授权主张）";
    case "read_evidence":
      return "read_evidence（读取授权摘录）";
    default:
      return tool;
  }
}

export function formatInvestigationCategory(cat: string): string {
  switch (cat) {
    case "question":
      return "已批准问题文本";
    case "symbol_labels":
      return "经脱敏的符号标签与句柄";
    case "bounded_excerpts":
      return "有界裁剪源码摘录（不含路径）";
    case "tool_history":
      return "结构化工具调用记录";
    default:
      return cat;
  }
}

export function formatInvestigation429Message(
  code: string,
  details?: { used?: number; limit?: number; resetsAt?: string | null },
): string {
  if (code === "RESOURCE_BUSY") {
    return "资源占用，可重试";
  }
  if (code === "INVESTIGATION_BUSY") {
    return "当前数据目录已有另一条在途调查或语义任务（单并发限制），请稍候重试。";
  }
  if (code === "INVESTIGATION_MEMORY_LIMIT") {
    return "当前进程内存接近上限，已暂停重型图调查查询。";
  }
  if (code === "SEMANTIC_QUOTA_EXCEEDED") {
    const used = details?.used ?? 10;
    const limit = details?.limit ?? 10;
    const reset = details?.resetsAt ? `，将于 ${details.resetsAt} 重置` : "";
    return `今日 UTC 外发配额不足（已用 ${used}/${limit}${reset}，启动多轮调查至少需剩余 2 次）。`;
  }
  return "当前受限（429），请稍后重试。";
}
