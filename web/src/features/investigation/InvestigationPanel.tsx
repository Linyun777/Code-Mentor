import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  cancelInvestigation,
  fetchInvestigation,
  fetchInvestigationCandidate,
  previewInvestigation,
  startInvestigation,
} from "../../api/client";
import { isResourceBusyError } from "../../api/resourceBusy";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";
import type {
  InvestigationCitation,
  InvestigationReportCandidate,
  InvestigationSide,
  SourceRange,
} from "../../api/types";
import { formatRoleLabel } from "../knowledge/knowledgeModel";
import {
  formatDailyLimit,
  shouldShowInvestigationAiSettingsLink,
} from "../settings/aiSettingsModel";
import {
  applyDetailResponse,
  applyPreviewResponse,
  applyRunStarted,
  applyStreamEvent,
  clearPreviewTicket,
  connectInvestigationEvents,
  countExecutedTools,
  createInitialInvestigationSession,
  DEFAULT_INVESTIGATION_MAX_TURNS,
  findCitationForEvidenceKey,
  formatInvestigation429Message,
  formatInvestigationCategory,
  formatInvestigationDiagnostic,
  formatInvestigationEventSummary,
  formatInvestigationMode,
  formatInvestigationReason,
  formatInvestigationStatus,
  formatInvestigationTool,
  interpretCandidateError,
  interpretCandidateProjection,
  INVESTIGATION_TURN_OPTIONS,
  isTerminalInvestigationStatus,
  resetSessionForTarget,
  resolveOutputTokenLimits,
  resolveTerminalDiagnosticCode,
  restoreInvestigationRun,
  type CandidateProjectionOutcome,
  type InvestigationAdoptedDraft,
  type InvestigationLaunchTarget,
  type InvestigationSessionState,
} from "./investigationModel";

function formatShortRange(range: SourceRange): string {
  return `L${range.startLineNumber}:${range.startColumn}–L${range.endLineNumber}:${range.endColumn}`;
}

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `inv-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function statusBadgeTone(status: string): string {
  switch (status) {
    case "ready":
      return "border-ok-border bg-ok-tint text-ok";
    case "running":
      return "border-accent-border bg-accent-tint text-accent";
    case "cancelled":
    case "partial":
      return "border-warn-border bg-warn-tint text-warn";
    case "superseded":
      return "border-hairline-strong bg-stage text-muted";
    default:
      return "border-danger-border bg-danger-tint text-danger";
  }
}

export interface InvestigationPanelProps {
  repoId: string | null;
  target: InvestigationLaunchTarget | null;
  visible: boolean;
  initialRunId?: string | null;
  onActiveRunChange?: (runId: string | null) => void;
  onInspectEvidence: (citation: InvestigationCitation, clickedSide: InvestigationSide | null) => void;
  onAdoptCandidate: (draft: InvestigationAdoptedDraft) => void;
  onOpenAiSettings?: () => void;
}

export function InvestigationPanel({
  repoId,
  target,
  visible,
  initialRunId = null,
  onActiveRunChange,
  onInspectEvidence,
  onAdoptCandidate,
  onOpenAiSettings,
}: InvestigationPanelProps) {
  // Strictly component-local memory: previewId and scopeDigest never leave React state.
  const [session, setSession] = useState<InvestigationSessionState>(() =>
    createInitialInvestigationSession(target?.targetKey ?? null),
  );
  const [question, setQuestion] = useState<string>(target?.defaultQuestion ?? "");
  const [maxTurns, setMaxTurns] = useState<number>(DEFAULT_INVESTIGATION_MAX_TURNS);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewStale, setPreviewStale] = useState(false);
  const [previewError, setPreviewError] = useState<ApiError | Error | null>(null);
  const [startingRun, setStartingRun] = useState(false);
  const [startError, setStartError] = useState<ApiError | Error | null>(null);
  const [cancellingRun, setCancellingRun] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<ApiError | Error | null>(null);

  const [adoptingCandidateId, setAdoptingCandidateId] = useState<string | null>(null);
  const [candidateFeedback, setCandidateFeedback] = useState<
    Record<string, Exclude<CandidateProjectionOutcome, { kind: "adopted" }>>
  >({});

  const seqRef = useRef(0);
  const previewEpochRef = useRef(0);
  const streamRef = useRef<{ close: () => void } | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const startAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const candidateAbortRef = useRef<AbortController | null>(null);
  const targetRef = useRef<InvestigationLaunchTarget | null>(target);
  targetRef.current = target;
  const initialRunIdRef = useRef<string | null>(initialRunId);
  initialRunIdRef.current = initialRunId;
  const onActiveRunChangeRef = useRef(onActiveRunChange);
  onActiveRunChangeRef.current = onActiveRunChange;

  const stopAllConnections = useCallback(() => {
    streamRef.current?.close();
    streamRef.current = null;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    startAbortRef.current?.abort();
    startAbortRef.current = null;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    candidateAbortRef.current?.abort();
    candidateAbortRef.current = null;
  }, []);

  const loadDetail = useCallback(
    async (runId: string, expectedSeq: number, subscribeIfRunning = false) => {
      if (!repoId) return;
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const detail = await fetchInvestigation(repoId, runId, controller.signal);
        if (controller.signal.aborted || seqRef.current !== expectedSeq) return;
        setSession((prev) => applyDetailResponse(prev, runId, detail));
        if (subscribeIfRunning && !isTerminalInvestigationStatus(detail.status) && !streamRef.current) {
          const eventsUrl = `/api/v1/repos/${encodeURIComponent(repoId)}/investigations/${encodeURIComponent(runId)}/events`;
          streamRef.current = connectInvestigationEvents(eventsUrl, {
            onEvent: (ev) => {
              if (seqRef.current !== expectedSeq) return;
              setSession((prev) => applyStreamEvent(prev, runId, ev));
            },
            onTerminal: () => {
              if (seqRef.current !== expectedSeq) return;
              streamRef.current = null;
              void loadDetail(runId, expectedSeq);
            },
            onClosedOrError: () => {
              if (seqRef.current !== expectedSeq) return;
              streamRef.current = null;
              void loadDetail(runId, expectedSeq);
            },
          });
        }
      } catch (err) {
        if (controller.signal.aborted || seqRef.current !== expectedSeq) return;
        if (subscribeIfRunning && err instanceof ApiError && err.status === 404) {
          onActiveRunChangeRef.current?.(null);
          setSession(resetSessionForTarget(targetRef.current?.targetKey ?? null));
          return;
        }
        setDetailError(err instanceof Error ? err : new Error("获取调查详情失败"));
      } finally {
        if (!controller.signal.aborted && seqRef.current === expectedSeq) {
          setDetailLoading(false);
        }
      }
    },
    [repoId],
  );

  const invalidateActivePreview = useCallback((markStale: boolean) => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    const nextEpoch = previewEpochRef.current + 1;
    previewEpochRef.current = nextEpoch;
    setPreviewLoading(false);
    setPreviewError(null);
    setStartError(null);
    if (markStale) {
      setPreviewStale(true);
    }
    setSession((prev) => clearPreviewTicket(prev, nextEpoch));
  }, []);

  const handleQuestionChange = (nextQuestion: string) => {
    setQuestion(nextQuestion);
    invalidateActivePreview(true);
  };

  const handleMaxTurnsChange = (nextMaxTurns: number) => {
    setMaxTurns(nextMaxTurns);
    invalidateActivePreview(true);
  };

  const runPreview = useCallback(
    async (customQuestion?: string, customMaxTurns?: number) => {
      const currentTarget = targetRef.current;
      if (!repoId || !currentTarget) return;
      const trimmed = (customQuestion ?? question).trim();
      if (!trimmed) {
        setPreviewError(new Error("请输入调查问题（1–500 字符）。"));
        return;
      }

      const seq = seqRef.current;
      const targetKey = currentTarget.targetKey;
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      const reqEpoch = previewEpochRef.current + 1;
      previewEpochRef.current = reqEpoch;

      setPreviewLoading(true);
      setPreviewStale(false);
      setPreviewError(null);
      setStartError(null);
      setSession((prev) => clearPreviewTicket(prev, reqEpoch));

      try {
        const result = await previewInvestigation(
          repoId,
          {
            mode: currentTarget.mode,
            question: trimmed,
            modeSubject: currentTarget.modeSubject,
            maxTurns: customMaxTurns ?? maxTurns,
          },
          controller.signal,
        );
        if (controller.signal.aborted || seqRef.current !== seq || previewEpochRef.current !== reqEpoch) {
          return;
        }
        setSession((prev) => applyPreviewResponse(prev, targetKey, result, reqEpoch));
      } catch (err) {
        if (controller.signal.aborted || seqRef.current !== seq || previewEpochRef.current !== reqEpoch) {
          return;
        }
        setPreviewError(err instanceof Error ? err : new Error("生成调查范围预览失败"));
      } finally {
        if (!controller.signal.aborted && seqRef.current === seq && previewEpochRef.current === reqEpoch) {
          setPreviewLoading(false);
        }
      }
    },
    [repoId, question, maxTurns],
  );

  // Immediately clear unsubmitted previewId & scopeDigest if user switches away from Investigation tab.
  useEffect(() => {
    if (!visible) {
      invalidateActivePreview(false);
    }
  }, [visible, invalidateActivePreview]);

  // Reset all in-memory state, close SSE, and abort late requests whenever repo or target changes (or on unmount).
  const targetKey = target?.targetKey ?? null;
  useEffect(() => {
    const nextSeq = seqRef.current + 1;
    seqRef.current = nextSeq;
    previewEpochRef.current = 0;
    stopAllConnections();

    setPreviewLoading(false);
    setPreviewStale(false);
    setPreviewError(null);
    setStartingRun(false);
    setStartError(null);
    setCancellingRun(false);
    setDetailLoading(false);
    setDetailError(null);
    setAdoptingCandidateId(null);
    setCandidateFeedback({});

    const currentTarget = targetRef.current;
    const restoredRunId = initialRunIdRef.current;
    if (currentTarget && repoId && restoredRunId) {
      setQuestion(currentTarget.defaultQuestion);
      setMaxTurns(DEFAULT_INVESTIGATION_MAX_TURNS);
      setSession(restoreInvestigationRun(currentTarget.targetKey, restoredRunId));
      void loadDetail(restoredRunId, nextSeq, true);
    } else if (currentTarget) {
      setSession(resetSessionForTarget(targetKey));
      setQuestion(currentTarget.defaultQuestion);
      setMaxTurns(DEFAULT_INVESTIGATION_MAX_TURNS);
      if (repoId) {
        void (async () => {
          const controller = new AbortController();
          previewAbortRef.current = controller;
          const reqEpoch = 0;
          setPreviewLoading(true);
          try {
            const result = await previewInvestigation(
              repoId,
              {
                mode: currentTarget.mode,
                question: currentTarget.defaultQuestion,
                modeSubject: currentTarget.modeSubject,
                maxTurns: DEFAULT_INVESTIGATION_MAX_TURNS,
              },
              controller.signal,
            );
            if (
              controller.signal.aborted ||
              seqRef.current !== nextSeq ||
              previewEpochRef.current !== reqEpoch
            ) {
              return;
            }
            setSession((prev) => applyPreviewResponse(prev, currentTarget.targetKey, result, reqEpoch));
          } catch (err) {
            if (
              controller.signal.aborted ||
              seqRef.current !== nextSeq ||
              previewEpochRef.current !== reqEpoch
            ) {
              return;
            }
            setPreviewError(err instanceof Error ? err : new Error("生成调查范围预览失败"));
          } finally {
            if (
              !controller.signal.aborted &&
              seqRef.current === nextSeq &&
              previewEpochRef.current === reqEpoch
            ) {
              setPreviewLoading(false);
            }
          }
        })();
      }
    } else {
      setSession(resetSessionForTarget(targetKey));
      setQuestion("");
    }

    return () => {
      seqRef.current += 1;
      stopAllConnections();
    };
  }, [repoId, targetKey, stopAllConnections, loadDetail]);

  const handleConfirmStart = async () => {
    const preview = session.preview;
    const currentTarget = targetRef.current;
    if (!repoId || !preview || !currentTarget) return;

    const seq = seqRef.current;
    const targetKeySnapshot = currentTarget.targetKey;
    startAbortRef.current?.abort();
    const controller = new AbortController();
    startAbortRef.current = controller;

    setStartingRun(true);
    setStartError(null);
    setDetailError(null);
    setCandidateFeedback({});

    try {
      const accepted = await startInvestigation(
        repoId,
        {
          previewId: preview.previewId,
          scopeDigest: preview.scopeDigest,
          requestId: makeRequestId(),
          consent: true,
        },
        controller.signal,
      );
      if (controller.signal.aborted || seqRef.current !== seq) return;

      // Immediately clear previewId & scopeDigest on acceptance.
      previewEpochRef.current += 1;
      setPreviewStale(false);
      setSession((prev) => applyRunStarted(prev, targetKeySnapshot, accepted));
      onActiveRunChangeRef.current?.(accepted.runId);
      streamRef.current?.close();
      streamRef.current = null;

      if (isTerminalInvestigationStatus(accepted.status)) {
        void loadDetail(accepted.runId, seq);
      } else {
        streamRef.current = connectInvestigationEvents(accepted.eventsUrl, {
          onEvent: (ev) => {
            if (seqRef.current !== seq) return;
            setSession((prev) => applyStreamEvent(prev, accepted.runId, ev));
          },
          onTerminal: () => {
            if (seqRef.current !== seq) return;
            streamRef.current = null;
            void loadDetail(accepted.runId, seq);
          },
          onClosedOrError: () => {
            if (seqRef.current !== seq) return;
            streamRef.current = null;
            void loadDetail(accepted.runId, seq);
          },
        });
      }
    } catch (err) {
      if (controller.signal.aborted || seqRef.current !== seq) return;
      setStartError(err instanceof Error ? err : new Error("启动调查失败"));
    } finally {
      if (!controller.signal.aborted && seqRef.current === seq) {
        setStartingRun(false);
      }
    }
  };

  const handleCancelRun = async () => {
    if (!repoId || !session.activeRunId) return;
    const seq = seqRef.current;
    const runId = session.activeRunId;
    setCancellingRun(true);
    setDetailError(null);
    try {
      const detail = await cancelInvestigation(repoId, runId);
      if (seqRef.current !== seq) return;
      if (isTerminalInvestigationStatus(detail.status)) {
        streamRef.current?.close();
        streamRef.current = null;
      }
      setSession((prev) => applyDetailResponse(prev, runId, detail));
    } catch (err) {
      if (seqRef.current !== seq) return;
      setDetailError(err instanceof Error ? err : new Error("取消调查失败"));
    } finally {
      if (seqRef.current === seq) {
        setCancellingRun(false);
      }
    }
  };

  const handleClickEvidenceKey = (evidenceKey: string, side?: InvestigationSide) => {
    const detail = session.detail;
    if (!detail) return;
    const resolved = findCitationForEvidenceKey(detail.evidence, evidenceKey, side);
    if (!resolved) return;
    onInspectEvidence(resolved.citation, resolved.clickedSide);
  };

  const handleAdoptCandidate = async (candidate: InvestigationReportCandidate) => {
    const detail = session.detail;
    if (!repoId || !detail) return;
    const seq = seqRef.current;
    candidateAbortRef.current?.abort();
    const controller = new AbortController();
    candidateAbortRef.current = controller;

    setAdoptingCandidateId(candidate.id);
    setCandidateFeedback((prev) => {
      const next = { ...prev };
      delete next[candidate.id];
      return next;
    });

    try {
      const projection = await fetchInvestigationCandidate(
        repoId,
        detail.runId,
        candidate.id,
        controller.signal,
      );
      if (controller.signal.aborted || seqRef.current !== seq) return;
      const outcome = interpretCandidateProjection(projection);
      if (outcome.kind === "adopted") {
        onAdoptCandidate(outcome.draft);
      } else {
        setCandidateFeedback((prev) => ({ ...prev, [candidate.id]: outcome }));
      }
    } catch (err) {
      if (controller.signal.aborted || seqRef.current !== seq) return;
      const outcome =
        err instanceof ApiError
          ? interpretCandidateError(candidate.id, {
              status: err.status,
              code: err.code,
              message: err.message,
              body: err.body,
            })
          : interpretCandidateError(candidate.id, {
              message: err instanceof Error ? err.message : "读取候选投影失败",
            });
      if (outcome.kind !== "adopted") {
        setCandidateFeedback((prev) => ({ ...prev, [candidate.id]: outcome }));
      }
    } finally {
      if (!controller.signal.aborted && seqRef.current === seq) {
        setAdoptingCandidateId(null);
      }
    }
  };

  const latestEvent = session.events[session.events.length - 1] ?? null;
  const currentRunStatus = session.detail?.status ?? latestEvent?.data.status ?? (session.activeRunId ? "running" : null);
  const executedToolCount = countExecutedTools(session.events);
  const terminalDiagnosticCode = resolveTerminalDiagnosticCode(session.detail, session.events);
  const previewOutputLimits = session.preview ? resolveOutputTokenLimits(session.preview.limits) : null;
  const detailOutputLimits = session.detail ? resolveOutputTokenLimits(session.detail.scope.limits) : null;
  const canCancel = Boolean(
    session.activeRunId && (session.streamActive || currentRunStatus === "running"),
  );

  return (
    <div
      data-testid="investigation-panel"
      data-mode={target?.mode ?? ""}
      data-has-preview={session.preview ? "true" : "false"}
      data-active-run-id={session.activeRunId ?? ""}
      data-run-status={currentRunStatus ?? ""}
      data-diagnostic-code={terminalDiagnosticCode ?? ""}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-surface p-3 space-y-3 text-xs"
    >
      {!repoId || !target ? (
        <div
          data-testid="investigation-empty-state"
          className="rounded-lg border border-hairline bg-stage p-4 text-center text-muted space-y-1.5"
        >
          <div className="font-medium text-ink">尚未选择调查对象</div>
          <div className="text-[11px] text-muted">
            请在 Explore 选中符号、在 Changes 选中变更条目，或在 Knowledge 召回项上点击「调查」以发起只读范围预览。
          </div>
        </div>
      ) : (
        <>
          {/* Selected Target + Question Form */}
          <div
            data-testid="investigation-target-box"
            className="rounded-lg border border-hairline bg-stage p-2.5 space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="rounded border border-accent-border bg-accent-tint px-1.5 py-0.5 text-[10px] font-medium text-accent">
                {formatInvestigationMode(target.mode)}
              </span>
              <span className="truncate font-mono text-[10px] cm-tabular text-faint" title={target.subtitle}>
                {target.subtitle}
              </span>
            </div>
            <div className="truncate font-mono text-xs font-semibold text-ink" title={target.label}>
              {target.label}
            </div>

            <div className="space-y-1">
              <label htmlFor="investigation-question-input" className="block text-[10px] text-muted">
                调查问题（1–500 字符，禁止包含敏感路径或提交号）：
              </label>
              <textarea
                id="investigation-question-input"
                data-testid="investigation-question-input"
                rows={2}
                maxLength={500}
                value={question}
                onChange={(e) => handleQuestionChange(e.target.value)}
                className="w-full rounded-md border border-hairline-strong bg-surface p-1.5 text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-[10px] text-muted">
                <span>最大轮数</span>
                <select
                  data-testid="investigation-max-turns-select"
                  value={maxTurns}
                  onChange={(e) => handleMaxTurnsChange(Number(e.target.value))}
                  className="cm-select rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] cm-tabular text-ink"
                >
                  {INVESTIGATION_TURN_OPTIONS.map((turns) => (
                    <option key={turns} value={turns}>
                      {turns} 轮
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                data-testid="investigation-preview-btn"
                disabled={previewLoading || !question.trim()}
                onClick={() => void runPreview()}
                className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent-tint-strong disabled:opacity-40"
              >
                {previewLoading ? "生成预览中..." : session.preview ? "刷新范围预览" : "生成范围预览"}
              </button>
            </div>
          </div>

          {/* Preview Error */}
          {previewError && (
            <div
              data-testid="investigation-preview-error"
              data-error-code={previewError instanceof ApiError ? previewError.code : "ERROR"}
              className={
                isResourceBusyError(previewError)
                  ? ""
                  : "rounded-md border border-danger-border bg-danger-tint px-2.5 py-2 text-[11px] text-danger"
              }
            >
              {isResourceBusyError(previewError) ? (
                <ResourceBusyNotice
                  compact
                  retrying={previewLoading}
                  detail={previewError.message}
                  onRetry={() => void runPreview()}
                />
              ) : (
                <>
                  {previewError instanceof ApiError ? `${previewError.code}: ` : ""}
                  {previewError.message}
                </>
              )}
            </div>
          )}

          {/* Scope Confirmation Preview Card (previewId & scopeDigest strictly in component memory) */}
          {session.preview && (
            <div
              data-testid="investigation-preview-card"
              data-provider={session.preview.provider}
              data-local-only-reason={session.preview.localOnlyReason ?? ""}
              className="rounded-lg border border-warn-border bg-stage p-2.5 space-y-2 text-[11px]"
            >
              <div className="flex items-center justify-between gap-2 border-b border-hairline pb-1.5">
                <span className="font-semibold text-warn">范围确认预览（零外发）</span>
                <span className="font-mono text-[10px] text-muted">
                  {session.preview.provider} / {session.preview.model}
                </span>
              </div>

              {session.preview.localOnlyReason && (
                <div
                  data-testid="investigation-local-only-banner"
                  data-reason={session.preview.localOnlyReason}
                  className="rounded-md border border-accent-border bg-accent-tint px-2 py-1.5 text-[10px] text-ink"
                >
                  <span className="font-mono font-semibold text-accent">
                    运行方式：{session.preview.provider}（{session.preview.localOnlyReason}）
                  </span>
                  <div className="mt-0.5 text-muted">
                    {formatInvestigationReason(session.preview.localOnlyReason)}
                  </div>
                  {shouldShowInvestigationAiSettingsLink(session.preview) && onOpenAiSettings && (
                    <div className="mt-1.5">
                      <button
                        type="button"
                        data-testid="investigation-open-ai-settings-btn"
                        onClick={onOpenAiSettings}
                        className="cm-pressable rounded-md border border-accent-border bg-surface px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-subtle"
                      >
                        打开 AI 配置
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Version & Scope */}
              <div className="space-y-1 rounded-md border border-hairline bg-surface p-2 font-mono text-[10px] cm-tabular text-ink">
                <div>
                  <span className="text-faint">版本：</span>
                  {session.preview.base === session.preview.head
                    ? `单快照 ${session.preview.head.slice(0, 12)}`
                    : `${session.preview.base.slice(0, 10)} → ${session.preview.head.slice(0, 10)}`}
                </div>
                <div>
                  <span className="text-faint">授权包：</span>
                  {session.preview.packageIds.length > 0
                    ? session.preview.packageIds.join(", ")
                    : "（默认锚点所在包）"}
                </div>
                <div>
                  <span className="text-faint">初始锚点（{session.preview.anchors.length}）：</span>
                  <div className="mt-0.5 space-y-0.5">
                    {session.preview.anchors.map((a, idx) => (
                      <div key={`${a.side}:${a.evidenceId}:${idx}`} className="truncate text-muted">
                        [{a.side === "old" ? "旧" : "新"} · {formatRoleLabel(a.role)}] {a.path}:
                        {a.range.startLineNumber}
                        {a.availability === "blocked" ? " (受限 409)" : ""}
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Allowed Categories, Tools & Budget */}
              <div className="space-y-1.5 rounded-md border border-hairline bg-surface p-2 text-[10px]">
                <div>
                  <div className="text-muted font-medium">允许的数据种类：</div>
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {session.preview.categories.map((cat) => (
                      <span
                        key={cat}
                        className="rounded border border-hairline bg-stage px-1.5 py-0.25 text-ink"
                      >
                        {formatInvestigationCategory(cat)}
                      </span>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-muted font-medium cm-tabular">
                    只读工具白名单（{session.preview.tools.length}）：
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-1 font-mono text-[9px]">
                    {session.preview.tools.map((t) => (
                      <span
                        key={t}
                        title={formatInvestigationTool(t)}
                        className="rounded border border-accent-border bg-accent-tint px-1.5 py-0.25 text-accent"
                      >
                        {t}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="border-t border-hairline pt-1 font-mono text-[9px] cm-tabular text-faint flex flex-wrap gap-x-2.5 gap-y-0.5">
                  <span data-testid="investigation-preview-max-turns">
                    轮次 ≤{session.preview.maxTurns}
                  </span>
                  <span data-testid="investigation-preview-max-tools">
                    工具 ≤{session.preview.limits.maxTools}
                  </span>
                  <span data-testid="investigation-preview-explore-tokens">
                    探索输出 ≤{previewOutputLimits!.exploreMaxOutputTokens} tok
                  </span>
                  <span data-testid="investigation-preview-final-tokens">
                    终态输出 ≤{previewOutputLimits!.finalMaxOutputTokens} tok
                  </span>
                  <span data-testid="investigation-preview-token-stop">
                    止损 ≤{session.preview.limits.tokenStop} tok
                  </span>
                  <span>跳数 ≤{session.preview.limits.maxHops}</span>
                  <span>摘录 ≤{session.preview.limits.maxExcerpts}</span>
                  <span>单轮 ≤{session.preview.limits.maxRequestBytes} B</span>
                  <span>总字节 ≤{session.preview.limits.maxTotalBytes} B</span>
                  <span>时限 {session.preview.limits.runSeconds}s</span>
                  <span data-testid="investigation-preview-daily-limit">
                    日配额 {formatDailyLimit(session.preview.limits.dailyLimit, "/UTC日")}
                  </span>
                </div>
                {session.preview.historyMetered && (
                  <div className="text-[10px] text-faint">
                    后续工具结果与重发历史将计入用量。
                  </div>
                )}
              </div>

              {startError && (
                <div
                  data-testid="investigation-start-error"
                  data-error-code={startError instanceof ApiError ? startError.code : "ERROR"}
                  className="rounded-md border border-danger-border bg-danger-tint px-2 py-1.5 text-[10px] text-ink"
                >
                  <span className="font-mono font-semibold text-danger">
                    {startError instanceof ApiError ? startError.code : "ERROR"}
                  </span>
                  ：
                  {startError instanceof ApiError && startError.status === 429
                    ? formatInvestigation429Message(startError.code, startError.body.details)
                    : startError.message}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="investigation-cancel-preview-btn"
                  onClick={() => invalidateActivePreview(false)}
                  className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] text-muted hover:text-ink"
                >
                  取消预览
                </button>
                <button
                  type="button"
                  data-testid="investigation-confirm-start-btn"
                  disabled={startingRun || previewLoading}
                  onClick={() => void handleConfirmStart()}
                  className="cm-pressable rounded-md bg-accent px-3 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                >
                  {startingRun ? "启动中..." : "确认并启动调查"}
                </button>
              </div>
            </div>
          )}

          {!session.preview && (previewStale || !session.activeRunId) && (
            <div
              data-testid="investigation-preview-stale-bar"
              data-stale={previewStale ? "true" : "false"}
              className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-stage px-2.5 py-2 text-[10px] text-muted"
            >
              <span>
                {previewLoading
                  ? "正在生成范围预览..."
                  : previewStale
                    ? "参数已变更，旧预览票据已清除，请重新生成预览后再启动。"
                    : "请先生成范围预览以确认授权范围。"}
              </span>
              <button
                type="button"
                data-testid="investigation-confirm-start-btn"
                disabled={true}
                className="shrink-0 rounded-md bg-accent px-3 py-1 text-[11px] font-medium text-white disabled:opacity-40"
              >
                确认并启动调查
              </button>
            </div>
          )}

          {/* Live SSE Progress & Cancel */}
          {session.activeRunId && (
            <div
              data-testid="investigation-live-progress"
              data-run-id={session.activeRunId}
              data-stream-active={session.streamActive ? "true" : "false"}
              data-terminal-received={session.terminalReceived ? "true" : "false"}
              className="rounded-lg border border-hairline bg-stage p-2.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-mono text-[10px] cm-tabular text-muted truncate">
                    run {session.activeRunId.slice(0, 10)}
                  </span>
                  {currentRunStatus && (
                    <span
                      data-testid="investigation-status-badge"
                      data-status={currentRunStatus}
                      className={`rounded border px-1.5 py-0.25 text-[10px] font-medium ${statusBadgeTone(currentRunStatus)}`}
                    >
                      {formatInvestigationStatus(currentRunStatus)}
                    </span>
                  )}
                  {session.events.length > 0 && (
                    <span
                      data-testid="investigation-tool-count"
                      data-executed-tools={executedToolCount}
                      className="rounded border border-hairline bg-surface px-1.5 py-0.25 font-mono text-[9px] cm-tabular text-muted"
                    >
                      工具 {executedToolCount}
                    </span>
                  )}
                </div>
                {canCancel && (
                  <button
                    type="button"
                    data-testid="investigation-cancel-run-btn"
                    disabled={cancellingRun}
                    onClick={() => void handleCancelRun()}
                    className="cm-pressable shrink-0 rounded-md border border-danger-border bg-danger-tint px-2 py-0.5 text-[10px] font-medium text-danger hover:bg-subtle disabled:opacity-40"
                  >
                    {cancellingRun ? "取消中..." : "取消调查"}
                  </button>
                )}
              </div>

              {session.events.length > 0 && (
                <div
                  data-testid="investigation-events-list"
                  className="max-h-36 overflow-y-auto space-y-1 rounded-md border border-hairline bg-surface p-2 font-mono text-[10px] cm-tabular"
                >
                  {session.events.map((ev) => {
                    const rejectedTool = ev.event === "tool_finished" && ev.data.executed === false;
                    const correctionDispatch = ev.event === "model_sent" && ev.data.correctionUsed === true;
                    const rowTone = rejectedTool
                      ? "text-warn"
                      : correctionDispatch
                        ? "text-accent"
                        : "text-ink";
                    return (
                      <div
                        key={ev.id}
                        data-testid="investigation-event-row"
                        data-event-seq={ev.id}
                        data-event-name={ev.event}
                        data-phase={ev.data.phase ?? ""}
                        data-executed={ev.data.executed === undefined ? "" : String(ev.data.executed)}
                        data-diagnostic-code={ev.data.diagnosticCode ?? ""}
                        data-correction-used={ev.data.correctionUsed ? "true" : ""}
                        data-correction-step={ev.data.correctionStep ?? ""}
                        className={`flex items-center justify-between gap-2 border-l-2 pl-2 ${
                          rejectedTool
                            ? "border-warn-border"
                            : correctionDispatch
                              ? "border-accent-border"
                              : "border-hairline"
                        } ${rowTone}`}
                      >
                        <span className="truncate">{formatInvestigationEventSummary(ev)}</span>
                        <span className="shrink-0 text-faint">
                          {ev.data.provider ?? ev.data.status}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              {!session.detail && terminalDiagnosticCode && (
                <div
                  data-testid="investigation-diagnostic-detail"
                  data-diagnostic-code={terminalDiagnosticCode}
                  className="rounded-md border border-warn-border bg-warn-tint px-2 py-1 text-[10px] text-ink break-all"
                >
                  {formatInvestigationDiagnostic(terminalDiagnosticCode)}
                </div>
              )}

              {detailLoading && (
                <div className="text-[10px] text-muted">正在同步完整调查报告与本机证据账本...</div>
              )}
              {detailError && (
                <div data-testid="investigation-detail-error" className="text-[10px] text-danger">
                  {detailError.message}
                </div>
              )}
            </div>
          )}

          {/* Sealed Report, Clickable Evidence Aliases & Candidates */}
          {session.detail && (
            <div
              data-testid="investigation-report-view"
              data-run-id={session.detail.runId}
              data-status={session.detail.status}
              data-diagnostic-code={terminalDiagnosticCode ?? ""}
              className="space-y-2.5"
            >
              {/* Usage, Resolved Limits & Non-ready reason */}
              <div className="rounded-lg border border-hairline bg-stage px-2.5 py-2 font-mono text-[10px] cm-tabular text-muted space-y-0.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span>
                    provider: {session.detail.scope.provider} · calls: {session.detail.usage.calls}
                  </span>
                  <span className="text-ink">
                    {session.detail.usage.requestBytes} B · tok{" "}
                    {session.detail.usage.inputTokens ?? "未知"}/
                    {session.detail.usage.outputTokens ?? "未知"}
                  </span>
                </div>
                <div
                  data-testid="investigation-detail-limits"
                  data-explore-tokens={detailOutputLimits!.exploreMaxOutputTokens}
                  data-final-tokens={detailOutputLimits!.finalMaxOutputTokens}
                  className="text-[9px] text-faint"
                >
                  轮次 ≤{session.detail.scope.maxTurns} · 工具 ≤{session.detail.scope.limits.maxTools} ·
                  输出 {detailOutputLimits!.exploreMaxOutputTokens}/
                  {detailOutputLimits!.finalMaxOutputTokens} tok · 止损{" "}
                  {session.detail.scope.limits.tokenStop} tok
                </div>
              </div>

              {(session.detail.status !== "ready" || terminalDiagnosticCode) && (
                <div
                  data-testid="investigation-nonready-banner"
                  data-status={session.detail.status}
                  data-reason={session.detail.reason ?? ""}
                  data-diagnostic-code={terminalDiagnosticCode ?? ""}
                  className="rounded-lg border border-warn-border bg-warn-tint p-2.5 text-[11px] text-ink space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono font-semibold text-[10px] text-warn">
                    <span>
                      {session.detail.status.toUpperCase()}
                      {session.detail.reason ? ` · ${session.detail.reason}` : ""}
                    </span>
                    {terminalDiagnosticCode && (
                      <span
                        data-testid="investigation-diagnostic-badge"
                        data-diagnostic-code={terminalDiagnosticCode}
                        className="rounded border border-warn-border bg-surface px-1.5 py-0.25 text-[9px] text-warn"
                      >
                        诊断：{terminalDiagnosticCode}
                      </span>
                    )}
                  </div>
                  {terminalDiagnosticCode && (
                    <div
                      data-testid="investigation-diagnostic-detail"
                      data-diagnostic-code={terminalDiagnosticCode}
                      className="break-all"
                    >
                      {formatInvestigationDiagnostic(terminalDiagnosticCode)}
                    </div>
                  )}
                  {session.detail.reason &&
                    (!terminalDiagnosticCode || session.detail.reason !== terminalDiagnosticCode) && (
                      <div className="text-muted">
                        {formatInvestigationReason(session.detail.reason)}
                      </div>
                    )}
                </div>
              )}

              {session.detail.report && (
                <>
                  {/* Verified Facts */}
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-ok">
                      已核实事实（点击 E 别名跳转源码 / Diff）
                    </div>
                    {session.detail.report.facts.map((fact, idx) => (
                      <div
                        key={`fact-${idx}`}
                        data-testid="investigation-fact-item"
                        className="rounded-lg border border-hairline bg-stage p-2.5 space-y-1.5"
                      >
                        <p className="text-xs text-ink whitespace-pre-wrap break-words">
                          {fact.text}
                        </p>
                        <div className="flex flex-wrap items-center gap-1">
                          {fact.references.map((ref, rIdx) => (
                            <button
                              key={`${ref.evidenceKey}:${ref.side}:${rIdx}`}
                              type="button"
                              data-testid="investigation-evidence-ref"
                              data-evidence-key={ref.evidenceKey}
                              data-side={ref.side}
                              onClick={() => handleClickEvidenceKey(ref.evidenceKey, ref.side)}
                              className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-1.5 py-0.5 font-mono text-[10px] text-accent hover:bg-accent-tint-strong"
                            >
                              {ref.evidenceKey} ({ref.side === "old" ? "旧" : "新"})
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Interpretations (explicitly separated from facts) */}
                  {session.detail.report.interpretations.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-accent">
                        模型解释（推论，与事实分离）
                      </div>
                      {session.detail.report.interpretations.map((interp, idx) => (
                        <div
                          key={`interp-${idx}`}
                          data-testid="investigation-interpretation-item"
                          className="rounded-lg border border-accent-border bg-accent-tint p-2.5 space-y-1.5"
                        >
                          <p className="text-xs text-ink whitespace-pre-wrap break-words">
                            {interp.text}
                          </p>
                          <div className="flex flex-wrap items-center gap-1">
                            {interp.references.map((ref, rIdx) => (
                              <button
                                key={`${ref.evidenceKey}:${ref.side}:${rIdx}`}
                                type="button"
                                data-testid="investigation-evidence-ref"
                                data-evidence-key={ref.evidenceKey}
                                data-side={ref.side}
                                onClick={() => handleClickEvidenceKey(ref.evidenceKey, ref.side)}
                                className="cm-pressable rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] text-accent hover:border-accent"
                              >
                                {ref.evidenceKey} ({ref.side === "old" ? "旧" : "新"})
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Unknowns */}
                  {session.detail.report.unknowns.length > 0 && (
                    <div className="rounded-lg border border-hairline bg-stage p-2.5 space-y-1">
                      <div className="text-[10px] font-semibold text-warn">未知项 / 仍需人工核对</div>
                      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-muted">
                        {session.detail.report.unknowns.map((u, idx) => (
                          <li key={idx}>{u}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Knowledge Candidates */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-ink">
                        知识候选
                      </span>
                    </div>
                    {session.detail.report.candidates.length === 0 ? (
                      <div className="rounded-lg border border-hairline bg-stage p-2.5 text-[11px] text-muted">
                        本次调查未产出知识候选。
                      </div>
                    ) : (
                      session.detail.report.candidates.map((cand) => {
                        const feedback = candidateFeedback[cand.id] ?? null;
                        const isLoadingThis = adoptingCandidateId === cand.id;
                        return (
                          <div
                            key={cand.id}
                            data-testid="investigation-candidate-card"
                            data-candidate-id={cand.id}
                            data-adoptable={cand.adoptable ? "true" : "false"}
                            className="rounded-lg border border-hairline-strong bg-stage p-2.5 space-y-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-[10px] font-semibold text-accent">
                                候选 {cand.id}
                              </span>
                              <span
                                className={`rounded border px-1.5 py-0.25 font-mono text-[9px] ${
                                  cand.adoptable
                                    ? "border-ok-border bg-ok-tint text-ok"
                                    : "border-warn-border bg-warn-tint text-warn"
                                }`}
                              >
                                {cand.adoptable
                                  ? "可核验预填"
                                  : `暂不可采纳 (${cand.unadoptableReason ?? "blocked"})`}
                              </span>
                            </div>

                            <p className="text-xs text-ink whitespace-pre-wrap break-words">
                              {cand.text || "（正文已按安全披露策略隐藏）"}
                            </p>

                            {cand.bindings.length > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {cand.bindings.map((b, bIdx) => (
                                  <button
                                    key={`${b.evidenceKey}:${b.role}:${b.side}:${bIdx}`}
                                    type="button"
                                    data-testid="investigation-evidence-ref"
                                    data-evidence-key={b.evidenceKey}
                                    data-side={b.side}
                                    onClick={() => handleClickEvidenceKey(b.evidenceKey, b.side)}
                                    className="cm-pressable rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 font-mono text-[9px] text-accent hover:border-accent"
                                  >
                                    {b.evidenceKey} · {formatRoleLabel(b.role)} (
                                    {b.side === "old" ? "旧" : "新"})
                                  </button>
                                ))}
                              </div>
                            )}

                            {/* Real-time projection feedback (unadoptable / 409 superseded / error) */}
                            {feedback && feedback.kind === "unadoptable" && (
                              <div
                                data-testid="candidate-unadoptable-banner"
                                data-candidate-id={cand.id}
                                data-unadoptable-reason={feedback.reason}
                                className="rounded-md border border-warn-border bg-warn-tint px-2 py-1.5 text-[10px] text-ink space-y-0.5"
                              >
                                <div className="font-mono font-semibold text-warn">
                                  不可预填 · {feedback.reason}
                                </div>
                                <div>{feedback.message}</div>
                              </div>
                            )}

                            {feedback && feedback.kind === "superseded" && (
                              <div
                                data-testid="candidate-superseded-banner"
                                data-candidate-id={cand.id}
                                data-superseded-reason={feedback.reason}
                                className="rounded-md border border-danger-border bg-danger-tint px-2 py-1.5 text-[10px] text-ink space-y-1"
                              >
                                <div className="font-mono font-semibold text-danger">
                                  409 SUPERSEDED · {feedback.reason}
                                </div>
                                <div>{feedback.message}</div>
                                <button
                                  type="button"
                                  data-testid="candidate-reinvestigate-btn"
                                  onClick={() => void runPreview()}
                                  className="cm-pressable rounded-md border border-accent-border bg-surface px-2 py-0.5 text-[10px] text-accent hover:bg-accent-tint"
                                >
                                  重新生成范围预览
                                </button>
                              </div>
                            )}

                            {feedback && feedback.kind === "error" && (
                              <div
                                data-testid="candidate-error-banner"
                                data-error-code={feedback.code}
                                className="rounded-md border border-danger-border bg-danger-tint px-2 py-1 text-[10px] text-danger"
                              >
                                {feedback.code}: {feedback.message}
                              </div>
                            )}

                            <div className="flex justify-end">
                              <button
                                type="button"
                                data-testid="investigation-adopt-candidate-btn"
                                data-candidate-id={cand.id}
                                disabled={isLoadingThis}
                                onClick={() => void handleAdoptCandidate(cand)}
                                className="cm-pressable rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                              >
                                {isLoadingThis ? "实时核验中..." : "带到知识编辑器"}
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}

              {/* Local Evidence Ledger (always browsable even on partial/cancelled/failed) */}
              {session.detail.evidence.length > 0 && (
                <div className="space-y-1 border-t border-hairline pt-2">
                  <div className="text-[10px] font-semibold text-muted cm-tabular">
                    本机已核实证据账本（{session.detail.evidence.length} 项）
                  </div>
                  {session.detail.evidence.map((cit) => {
                    const primary = cit.new ?? cit.old;
                    const primarySide: InvestigationSide | null = cit.new ? "new" : cit.old ? "old" : null;
                    const blocked =
                      cit.old?.availability === "blocked" || cit.new?.availability === "blocked";
                    return (
                      <button
                        key={cit.factId}
                        type="button"
                        data-testid="investigation-ledger-item"
                        data-fact-id={cit.factId}
                        onClick={() => onInspectEvidence(cit, primarySide)}
                        className="w-full rounded-md border border-hairline bg-stage px-2 py-1.5 text-left hover:border-accent-border space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-1.5 font-mono text-[10px]">
                          <span className="text-accent">
                            {cit.new?.evidenceKey ?? cit.old?.evidenceKey ?? cit.factId}
                          </span>
                          <div className="flex items-center gap-1">
                            {primary && (
                              <span className="text-faint">{formatRoleLabel(primary.role)}</span>
                            )}
                            {blocked && (
                              <span className="rounded border border-warn-border bg-warn-tint px-1 py-0.25 text-[9px] text-warn">
                                受限 409
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-[9px] cm-tabular text-muted">
                          {cit.old && (
                            <span className="truncate">
                              旧 {cit.old.path}:{formatShortRange(cit.old.excerptRange ?? cit.old.range)}
                            </span>
                          )}
                          {cit.new && (
                            <span className="truncate">
                              新 {cit.new.path}:{formatShortRange(cit.new.excerptRange ?? cit.new.range)}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
