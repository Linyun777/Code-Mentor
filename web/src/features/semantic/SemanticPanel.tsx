import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  confirmSemanticRun,
  fetchSemanticRun,
  previewSemantic,
} from "../../api/client";
import { isResourceBusyError } from "../../api/resourceBusy";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";
import type {
  SemanticCitation,
  SemanticPreviewResponse,
  SemanticRunDetail,
  SemanticSubject,
  SourceRange,
} from "../../api/types";
import {
  formatDailyLimit,
  shouldShowSemanticAiSettingsLink,
} from "../settings/aiSettingsModel";
import {
  formatFallbackReason,
  formatLimitationCode,
  formatLocalReason,
  formatOverrideReason,
  formatPriorityLabel,
  formatSemantic429Message,
  formatValidationDetail,
  isTerminalSemanticStatus,
} from "./semanticModel";

function formatShortRange(range: SourceRange): string {
  return `L${range.startLineNumber}:${range.startColumn}–L${range.endLineNumber}:${range.endColumn}`;
}

function priorityTone(priority: SemanticRunDetail["card"] extends infer C
  ? C extends { effectivePriority: infer P }
    ? P
    : never
  : never): string {
  switch (priority) {
    case "high":
      return "border-danger-border bg-danger-tint text-danger";
    case "low":
      return "border-hairline-strong bg-stage text-muted";
    case "normal":
      return "border-accent-border bg-accent-tint text-accent";
    default:
      return "border-accent-border bg-accent-tint text-accent";
  }
}

export interface SemanticPanelProps {
  repoId: string;
  subject: SemanticSubject;
  subjectKey: string;
  initialRunId?: string | null;
  autoAction?: "preview" | "open_run" | null;
  onClose: () => void;
  onInspectCitation: (citation: SemanticCitation) => void;
  onOpenAiSettings?: () => void;
  onRunSettled?: () => void;
}

export function SemanticPanel({
  repoId,
  subject,
  subjectKey,
  initialRunId = null,
  autoAction = null,
  onClose,
  onInspectCitation,
  onOpenAiSettings,
  onRunSettled,
}: SemanticPanelProps) {
  // Strictly component-local memory only (never URL / sessionStorage / localStorage / shared cache).
  const [preview, setPreview] = useState<SemanticPreviewResponse | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(initialRunId);
  const [runDetail, setRunDetail] = useState<SemanticRunDetail | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submittingRun, setSubmittingRun] = useState(false);
  const [previewError, setPreviewError] = useState<ApiError | Error | null>(null);
  const [confirmError, setConfirmError] = useState<ApiError | Error | null>(null);
  const [showFullOutbound, setShowFullOutbound] = useState(true);

  const viewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const settledRunRef = useRef<string | null>(null);
  const subjectRef = useRef(subject);
  subjectRef.current = subject;
  const onRunSettledRef = useRef(onRunSettled);
  onRunSettledRef.current = onRunSettled;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
  }, []);

  const triggerPreview = useCallback(async () => {
    const seq = viewSeqRef.current;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    setLoadingPreview(true);
    setPreviewError(null);
    setConfirmError(null);
    setPreview(null);
    try {
      const data = await previewSemantic(repoId, subjectRef.current, controller.signal);
      if (controller.signal.aborted || viewSeqRef.current !== seq) return;
      setPreview(data);
    } catch (err) {
      if (controller.signal.aborted || viewSeqRef.current !== seq) return;
      setPreviewError(err instanceof Error ? err : new Error("获取语义预览失败"));
    } finally {
      if (!controller.signal.aborted && viewSeqRef.current === seq) {
        setLoadingPreview(false);
      }
    }
  }, [repoId]);

  // Reset all in-memory preview/run state & abort in-flight work whenever subject changes or unmounts.
  useEffect(() => {
    const nextSeq = viewSeqRef.current + 1;
    viewSeqRef.current = nextSeq;
    previewAbortRef.current?.abort();
    stopPolling();
    settledRunRef.current = null;

    setPreview(null);
    setPreviewError(null);
    setConfirmError(null);
    setRunDetail(null);
    setActiveRunId(autoAction === "open_run" ? initialRunId : null);

    if (autoAction === "preview") {
      void triggerPreview();
    }

    return () => {
      viewSeqRef.current += 1;
      previewAbortRef.current?.abort();
      stopPolling();
    };
  }, [subjectKey, autoAction, initialRunId, stopPolling, triggerPreview]);

  // Poll GET K/semantic/runs/{runId} once per second ONLY while open and running.
  useEffect(() => {
    stopPolling();
    if (!activeRunId) {
      setRunDetail(null);
      return;
    }
    const seq = viewSeqRef.current;
    let cancelled = false;

    const pollOnce = async () => {
      if (cancelled || viewSeqRef.current !== seq) return;
      const controller = new AbortController();
      pollAbortRef.current = controller;
      try {
        const detail = await fetchSemanticRun(repoId, activeRunId, controller.signal);
        if (cancelled || controller.signal.aborted || viewSeqRef.current !== seq) return;
        setRunDetail(detail);
        if (isTerminalSemanticStatus(detail.status)) {
          if (settledRunRef.current !== detail.runId) {
            settledRunRef.current = detail.runId;
            onRunSettledRef.current?.();
          }
          return;
        }
        pollTimerRef.current = window.setTimeout(() => {
          void pollOnce();
        }, 1000);
      } catch (err) {
        if (cancelled || controller.signal.aborted || viewSeqRef.current !== seq) return;
        setPreviewError(err instanceof Error ? err : new Error("查询语义运行失败"));
      }
    };

    void pollOnce();
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [repoId, activeRunId, stopPolling]);

  const handleConfirmSend = async () => {
    if (!preview || preview.disposition !== "ready" || !preview.previewId || !preview.contextDigest) {
      return;
    }
    const seq = viewSeqRef.current;
    setSubmittingRun(true);
    setConfirmError(null);
    try {
      const accepted = await confirmSemanticRun(repoId, {
        previewId: preview.previewId,
        contextDigest: preview.contextDigest,
        consent: true,
      });
      if (viewSeqRef.current !== seq) return;
      // Clear local preview once accepted and switch into run view (polling if running).
      setPreview(null);
      settledRunRef.current = null;
      setActiveRunId(accepted.runId);
      if (isTerminalSemanticStatus(accepted.status)) {
        onRunSettled?.();
      }
    } catch (err) {
      if (viewSeqRef.current !== seq) return;
      setConfirmError(err instanceof Error ? err : new Error("提交语义复核失败"));
    } finally {
      if (viewSeqRef.current === seq) {
        setSubmittingRun(false);
      }
    }
  };

  const citationMap = useMemo(() => {
    const map = new Map<string, SemanticCitation>();
    for (const c of runDetail?.citations ?? []) {
      map.set(c.factId, c);
    }
    return map;
  }, [runDetail?.citations]);

  return (
    <div
      data-testid="semantic-panel"
      data-subject-kind={subject.kind}
      className="cm-panel-enter mt-2 rounded-lg border border-accent-border bg-surface p-2.5 space-y-2 text-[11px]"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-hairline pb-1.5">
        <span className="font-semibold text-accent">
          {subject.kind === "entry" ? "AI 入口说明" : "AI 变更语义复核"}
        </span>
        <div className="flex items-center gap-1.5">
          {(!preview || preview.disposition === "local_only") && !loadingPreview && (
            <button
              type="button"
              data-testid="semantic-refresh-preview-btn"
              onClick={() => void triggerPreview()}
              className="cm-pressable rounded-md border border-hairline-strong bg-stage px-1.5 py-0.5 text-[10px] text-accent hover:bg-subtle"
            >
              重新预览
            </button>
          )}
          <button
            type="button"
            data-testid="semantic-close-btn"
            onClick={onClose}
            className="cm-pressable rounded-md border border-hairline-strong bg-stage px-1.5 py-0.5 text-[10px] text-muted hover:text-ink"
          >
            收起
          </button>
        </div>
      </div>

      {/* Loading preview */}
      {loadingPreview && (
        <div data-testid="semantic-preview-loading" className="text-muted">
          正在本机组装外发预览并校验隐私过滤策略...
        </div>
      )}

      {/* Preview fetch error */}
      {previewError && (
        <div
          data-testid="semantic-preview-error"
          data-error-code={previewError instanceof ApiError ? previewError.code : "ERROR"}
          className={
            isResourceBusyError(previewError)
              ? ""
              : "rounded-md border border-danger-border bg-danger-tint px-2 py-1.5 text-danger"
          }
        >
          {isResourceBusyError(previewError) ? (
            <ResourceBusyNotice
              compact
              retrying={loadingPreview}
              detail={previewError.message}
              onRetry={() => void triggerPreview()}
            />
          ) : (
            <>
              {previewError instanceof ApiError ? `${previewError.code}: ` : ""}
              {previewError.message}
            </>
          )}
        </div>
      )}

      {/* Preview Box: local_only OR ready (strictly two separated blocks) */}
      {preview && (
        <div
          data-testid="semantic-preview-box"
          data-disposition={preview.disposition}
          data-local-reason={preview.reason ?? ""}
          className="space-y-2"
        >
          {preview.disposition === "local_only" ? (
            <div
              data-testid="semantic-local-only"
              data-local-reason={preview.reason ?? ""}
              className="rounded-md border border-warn-border bg-warn-tint p-2 text-ink space-y-1"
            >
              <div className="font-mono font-semibold text-[10px] text-warn">
                LOCAL_ONLY · {preview.reason ?? "unavailable"}
              </div>
              <div>{preview.message || formatLocalReason(preview.reason)}</div>
              {preview.validationDetail && (
                <div
                  data-testid="semantic-validation-detail"
                  data-validation-detail={preview.validationDetail}
                  className="font-mono text-[10px] text-muted break-all"
                >
                  诊断：{formatValidationDetail(preview.validationDetail)}
                </div>
              )}
              {shouldShowSemanticAiSettingsLink(preview) && onOpenAiSettings && (
                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="semantic-open-ai-settings-btn"
                    onClick={onOpenAiSettings}
                    className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent-tint-strong"
                  >
                    打开 AI 配置
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Block 1: Exact Outbound Payload & Byte Budget */}
              <div
                data-testid="semantic-outbound-section"
                className="rounded-lg border border-warn-border bg-stage p-2 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-semibold text-warn">
                    ① 将发送给供应商的精确文本与字节数
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowFullOutbound((v) => !v)}
                    className="text-[10px] text-accent hover:underline"
                  >
                    {showFullOutbound ? "折叠正文" : "展开完整请求正文"}
                  </button>
                </div>

                <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] cm-tabular text-muted">
                  <span>供应商: {preview.provider}</span>
                  <span>模型: {preview.model}</span>
                  <span data-testid="semantic-outbound-bytes" className="text-ink">
                    字节: {preview.outbound?.byteLength ?? 0}/{preview.budget.maxRequestBytes} B
                  </span>
                  <span>输出上限: {preview.budget.maxOutputTokens} tok</span>
                  <span data-testid="semantic-preview-daily-limit">
                    日配额: {formatDailyLimit(preview.budget.dailyLimit, " 次/UTC日")}
                  </span>
                </div>

                {showFullOutbound && preview.outbound && (
                  <pre
                    data-testid="semantic-outbound-body"
                    className="max-h-40 overflow-auto rounded-md border border-hairline bg-surface p-2 font-mono text-[10px] text-ink whitespace-pre-wrap break-all"
                  >
                    {preview.outbound.bodyText}
                  </pre>
                )}

                <div className="text-[10px] text-faint">
                  确认后，供应商将按其 API 条款处理上方正文。请核对内容后再发送。
                </div>
              </div>

              {/* Block 2: Local-Only Paths & Coordinates */}
              <div
                data-testid="semantic-local-citations"
                className="rounded-lg border border-hairline bg-stage p-2 space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-ink">
                    ② 仅本机显示的路径与坐标（不随请求外发）
                  </span>
                  {preview.omittedCount > 0 && (
                    <span
                      data-testid="semantic-omitted-count"
                      className="rounded border border-warn-border bg-warn-tint px-1.5 py-0.25 font-mono text-[9px] cm-tabular text-warn"
                    >
                      已省略 {preview.omittedCount} 项可选候选
                    </span>
                  )}
                </div>

                <div className="space-y-1">
                  {preview.citations.map((cit) => (
                    <div
                      key={cit.factId}
                      className="rounded-md border border-hairline bg-surface px-2 py-1 text-[10px] space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono text-accent">{cit.factId}</span>
                        <span className="truncate text-ink">{cit.factText}</span>
                      </div>
                      <div className="flex flex-wrap gap-2 font-mono text-[9px] cm-tabular text-muted">
                        {cit.old && (
                          <span>
                            [{cit.old.evidenceKey} 旧] {cit.old.path}:
                            {formatShortRange(cit.old.excerptRange ?? cit.old.range)}
                          </span>
                        )}
                        {cit.new && (
                          <span>
                            [{cit.new.evidenceKey} 新] {cit.new.path}:
                            {formatShortRange(cit.new.excerptRange ?? cit.new.range)}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Confirm Error (409 PREVIEW_EXPIRED/CONTEXT_CHANGED, 429 SEMANTIC_IN_PROGRESS/QUOTA_EXCEEDED) */}
              {confirmError && (
                <div
                  data-testid="semantic-confirm-error"
                  data-error-code={confirmError instanceof ApiError ? confirmError.code : "ERROR"}
                  className="rounded-md border border-danger-border bg-danger-tint px-2 py-1.5 text-ink space-y-0.5"
                >
                  <div className="font-mono font-semibold text-danger">
                    {confirmError instanceof ApiError ? confirmError.code : "ERROR"}
                  </div>
                  <div>
                    {confirmError instanceof ApiError && confirmError.status === 429
                      ? formatSemantic429Message(confirmError.code, confirmError.body.details)
                      : confirmError.message}
                  </div>
                </div>
              )}

              {/* Consent Action Buttons */}
              <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                {preview.existingRunId && (
                  <button
                    type="button"
                    data-testid="semantic-load-existing-btn"
                    onClick={() => {
                      setActiveRunId(preview.existingRunId);
                      setPreview(null);
                    }}
                    className="cm-pressable rounded-md border border-ok-border bg-ok-tint px-2 py-1 text-[11px] font-medium text-ok hover:bg-subtle"
                  >
                    读取已有结果（零外发）
                  </button>
                )}
                <button
                  type="button"
                  data-testid="semantic-cancel-btn"
                  onClick={() => {
                    setPreview(null);
                    setConfirmError(null);
                  }}
                  className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2.5 py-1 text-[11px] text-muted hover:text-ink"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="semantic-confirm-btn"
                  disabled={submittingRun}
                  onClick={() => void handleConfirmSend()}
                  className="cm-pressable rounded-md bg-accent px-3 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                >
                  {submittingRun ? "发送确认中..." : "确认发送本次预览"}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Run View (running / ready / fallback / superseded) */}
      {runDetail && (
        <div
          data-testid="semantic-run-view"
          data-run-id={runDetail.runId}
          data-run-status={runDetail.status}
          className="space-y-2"
        >
          {runDetail.status === "running" && (
            <div
              data-testid="semantic-running-box"
              className="rounded-md border border-accent-border bg-accent-tint p-2 text-ink cm-tabular"
            >
              语义复核运行中（<span className="font-mono text-accent">run {runDetail.runId.slice(0, 8)}</span>），每秒查询状态；切换或关闭不会丢弃已发出的后台任务。
            </div>
          )}

          {runDetail.status === "fallback" && (
            <div
              data-testid="semantic-fallback-box"
              data-fallback-reason={runDetail.fallbackReason ?? ""}
              className="rounded-md border border-warn-border bg-warn-tint p-2 text-ink space-y-1.5"
            >
              <div className="font-mono font-semibold text-[10px] text-warn">
                FALLBACK · {runDetail.fallbackReason ?? "unknown"}
              </div>
              <div>{formatFallbackReason(runDetail.fallbackReason)}</div>
              {runDetail.trace.validationDetail && (
                <div
                  data-testid="semantic-validation-detail"
                  data-validation-detail={runDetail.trace.validationDetail}
                  className="font-mono text-[10px] text-muted break-all"
                >
                  诊断：{formatValidationDetail(runDetail.trace.validationDetail)}
                </div>
              )}
              <button
                type="button"
                data-testid="semantic-retry-preview-btn"
                onClick={() => {
                  setActiveRunId(null);
                  setRunDetail(null);
                  void triggerPreview();
                }}
                className="cm-pressable rounded-md border border-warn-border bg-surface px-2 py-1 text-[10px] font-medium text-warn hover:bg-subtle"
              >
                重新预览并重试
              </button>
            </div>
          )}

          {runDetail.status === "superseded" && (
            <div
              data-testid="semantic-superseded-box"
              className="rounded-md border border-hairline bg-stage p-2 text-ink space-y-1.5"
            >
              <div className="font-mono font-semibold text-[10px] text-warn">
                SUPERSEDED · 历史语义运行已过时
              </div>
              <div className="text-[10px] text-muted">
                主张内容、个人审阅基线、仓库代数或策略已变化，旧卡片正文与优先级已隐藏，仅保留历史追溯。
              </div>
              <button
                type="button"
                data-testid="semantic-repreview-superseded-btn"
                onClick={() => {
                  setActiveRunId(null);
                  setRunDetail(null);
                  void triggerPreview();
                }}
                className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2 py-1 text-[10px] font-medium text-accent hover:bg-accent-tint-strong"
              >
                按当前状态重新预览
              </button>
            </div>
          )}

          {runDetail.status === "ready" && runDetail.card && (
            <div data-testid="semantic-card" className="space-y-2">
              {/* Priority & Override Header */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  data-testid="semantic-effective-priority"
                  data-priority={runDetail.card.effectivePriority ?? "entry"}
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${priorityTone(runDetail.card.effectivePriority)}`}
                >
                  {formatPriorityLabel(runDetail.card.effectivePriority)}
                </span>
                {runDetail.card.priorityOverrideReason && (
                  <span
                    data-testid="semantic-priority-override"
                    className="rounded border border-warn-border bg-warn-tint px-1.5 py-0.5 text-[10px] text-warn"
                  >
                    规则修正（原建议 {formatPriorityLabel(runDetail.card.suggestedPriority)}）：
                    {formatOverrideReason(runDetail.card.priorityOverrideReason)}
                  </span>
                )}
              </div>

              {/* Model Interpretation (explicitly badged, plain text only) */}
              <div
                data-testid="semantic-interpretation"
                className="rounded-lg border border-accent-border bg-accent-tint p-2 space-y-1"
              >
                <div className="flex items-center justify-between text-[10px]">
                  <span className="rounded border border-accent-border bg-surface px-1.5 py-0.25 font-medium text-accent">
                    模型推断
                  </span>
                  <span className="font-mono text-muted">
                    关联事实：{runDetail.card.interpretation.factIds.join(", ")}
                  </span>
                </div>
                <p className="text-xs text-ink whitespace-pre-wrap break-words">
                  {runDetail.card.interpretation.text}
                </p>
                {runDetail.card.priorityReason && (
                  <p className="text-[10px] text-muted border-t border-hairline pt-1">
                    排序理由：{runDetail.card.priorityReason.text}
                  </p>
                )}
              </div>

              {/* Core-rendered Facts & Clickable Citations */}
              <div className="space-y-1">
                <div className="text-[10px] font-medium text-muted">
                  源码事实（点击跳转源码 / Diff）：
                </div>
                {runDetail.card.facts.map((factSel) => {
                  const cit = citationMap.get(factSel.factId);
                  if (!cit) return null;
                  return (
                    <button
                      key={factSel.factId}
                      type="button"
                      data-testid="semantic-citation-btn"
                      data-fact-id={cit.factId}
                      data-evidence-keys={factSel.evidenceKeys.join(",")}
                      data-impact-available={cit.impactAvailable ? "true" : "false"}
                      onClick={() => onInspectCitation(cit)}
                      className="w-full rounded-md border border-hairline bg-stage px-2 py-1.5 text-left hover:border-accent-border space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-medium text-ink">
                          [{cit.factId}] {cit.factText}
                        </span>
                        {cit.impactAvailable && (
                          <span className="shrink-0 rounded border border-accent-border bg-accent-tint px-1 py-0.25 font-mono text-[9px] text-accent">
                            含影响图
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2 font-mono text-[9px] cm-tabular text-muted">
                        {cit.old && (
                          <span>
                            旧 {cit.old.path}:{formatShortRange(cit.old.excerptRange ?? cit.old.range)}
                          </span>
                        )}
                        {cit.new && (
                          <span>
                            新 {cit.new.path}:{formatShortRange(cit.new.excerptRange ?? cit.new.range)}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Model Unknowns */}
              {runDetail.card.unknowns.length > 0 && (
                <div className="rounded-md border border-hairline bg-stage p-2 space-y-1">
                  <div className="text-[10px] font-medium text-warn">仍需人工核对的问题</div>
                  <ul className="list-disc pl-4 space-y-0.5 text-[10px] text-muted">
                    {runDetail.card.unknowns.map((u, idx) => (
                      <li key={idx}>{u}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Core Limitations (cannot be removed by model) */}
              {runDetail.card.coreLimitations.length > 0 && (
                <div
                  data-testid="semantic-core-limitations"
                  className="flex flex-wrap gap-1"
                >
                  {runDetail.card.coreLimitations.map((lim) => (
                    <span
                      key={lim}
                      className="rounded border border-warn-border bg-warn-tint px-1.5 py-0.5 text-[9px] text-warn"
                    >
                      {formatLimitationCode(lim)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Read-only Trace Metadata */}
          <div
            data-testid="semantic-trace-meta"
            className="flex flex-wrap gap-x-2.5 gap-y-0.5 border-t border-hairline pt-1.5 font-mono text-[9px] cm-tabular text-faint"
          >
            <span>{runDetail.trace.provider}</span>
            <span>{runDetail.trace.responseModel ?? runDetail.trace.model}</span>
            <span>{runDetail.trace.templateVersion}</span>
            <span>{runDetail.trace.requestBytes} B</span>
            <span>
              tok: {runDetail.trace.usage.inputTokens ?? "未知"}/
              {runDetail.trace.usage.outputTokens ?? "未知"}
            </span>
            <span>
              耗时: {runDetail.trace.durationMs !== null ? `${runDetail.trace.durationMs} ms` : "—"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
