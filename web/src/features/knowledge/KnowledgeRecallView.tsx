import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ApiError, submitKnowledgeReviewBatch } from "../../api/client";
import { isResourceBusyError } from "../../api/resourceBusy";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";
import {
  queryKeys,
  useKnowledgeClaimHistoryQuery,
  useKnowledgeRecallQuery,
} from "../../api/queries";
import type {
  KnowledgeEvidenceRef,
  RecallFilter,
  RecallItem,
  RecallReason,
  SemanticCitation,
} from "../../api/types";
import { SemanticPanel } from "../semantic/SemanticPanel";
import {
  formatFallbackReason,
  formatPriorityLabel,
  sortRecallItemsByRecommendation,
  type RecallSortMode,
} from "../semantic/semanticModel";
import {
  buildReviewBatchPayload,
  canSelectRecallItem,
  formatConflictReason,
  formatEvidenceStatusLabel,
  formatMappingStatusLabel,
  formatReviewBlockLabel,
  formatRoleLabel,
  formatRuleCode,
} from "./knowledgeModel";

const STATUS_FILTERS: Array<{ id: RecallFilter; label: string }> = [
  { id: "attention", label: "待重读" },
  { id: "stale", label: "潜在失效" },
  { id: "insufficient", label: "证据不足" },
  { id: "unreviewed", label: "未审阅" },
  { id: "valid", label: "有效" },
  { id: "all", label: "全部" },
];

const DIRTY_LABELS: Record<string, string> = {
  staged: "已暂存",
  unstaged: "未暂存",
  untracked: "未跟踪",
  renamed: "重命名",
  conflicted: "合并冲突",
  submodule: "子模块变更",
};

function statusTone(status: RecallItem["evidenceStatus"]): string {
  switch (status) {
    case "valid":
      return "border-ok-border bg-ok-tint text-ok";
    case "potentially_stale":
      return "border-warn-border bg-warn-tint text-warn";
    case "insufficient_evidence":
      return "border-danger-border bg-danger-tint text-danger";
  }
}

function ClaimHistorySubpanel({ repoId, claimId }: { repoId: string; claimId: string }) {
  const historyQuery = useKnowledgeClaimHistoryQuery(repoId, claimId, true);
  if (historyQuery.isLoading) {
    return <div className="p-2 text-[10px] text-muted">加载版本与审阅历史中...</div>;
  }
  if (historyQuery.isError) {
    return (
      <div className="p-2 text-[10px] text-danger">
        历史读取失败：{historyQuery.error.message}
      </div>
    );
  }
  const items = historyQuery.data?.items ?? [];
  return (
    <div
      data-testid="claim-history-panel"
      data-claim-id={claimId}
      className="mt-1.5 space-y-1.5 border-t border-hairline pt-1.5 text-[10px]"
    >
      {items.map((ver) => (
        <div
          key={ver.claimVersionId}
          className="rounded-md border border-hairline bg-stage p-2 space-y-1"
        >
          <div className="flex items-center justify-between gap-2 font-mono cm-tabular text-faint">
            <span>
              v{ver.versionNo} · 快照 {ver.authoredSnapshotId.slice(0, 8)}
            </span>
            <span>{ver.createdAt.slice(0, 19).replace("T", " ")}</span>
          </div>
          <p className="text-ink whitespace-pre-wrap break-words">{ver.text}</p>
          {ver.reviews.length > 0 ? (
            <div className="space-y-0.5 text-ok font-mono cm-tabular">
              {ver.reviews.map((rev) => (
                <div key={rev.reviewId}>
                  已审阅于 {rev.reviewedCommit.slice(0, 7)} ({rev.reviewedAt.slice(0, 10)}) · rev{" "}
                  {rev.reviewId.slice(0, 8)}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-faint">该版本尚无审阅记录</div>
          )}
        </div>
      ))}
    </div>
  );
}

export interface KnowledgeRecallViewProps {
  repoId: string | null;
  defaultMode: "explicit" | "personal";
  allowModeSwitch: boolean;
  base: string | null;
  head: string | null;
  unitIdFilter: string | null;
  initialStatus?: RecallFilter;
  sessionPathForRepo: string | null;
  onSaveSessionPath: (repoId: string, absPath: string) => void;
  onInspectReason: (reason: RecallReason, item: RecallItem) => void;
  onInspectSemanticCitation?: (citation: SemanticCitation) => void;
  onInvestigateRecallItem?: (item: RecallItem, headSnapshotId: string) => void;
  onOpenEvidenceRef?: (ref: KnowledgeEvidenceRef, label: string) => void;
  onOpenAiSettings?: () => void;
  onStartEditClaim?: (item: RecallItem) => void;
  onClearUnitFilter?: () => void;
}

export function KnowledgeRecallView({
  repoId,
  defaultMode,
  allowModeSwitch,
  base,
  head,
  unitIdFilter,
  initialStatus = "attention",
  sessionPathForRepo,
  onSaveSessionPath,
  onInspectReason,
  onInspectSemanticCitation,
  onInvestigateRecallItem,
  onOpenEvidenceRef,
  onOpenAiSettings,
  onStartEditClaim,
  onClearUnitFilter,
}: KnowledgeRecallViewProps) {
  const queryClient = useQueryClient();
  const [recallMode, setRecallMode] = useState<"explicit" | "personal">(defaultMode);
  const [statusFilter, setStatusFilter] = useState<RecallFilter>(initialStatus);
  const [sortMode, setSortMode] = useState<RecallSortMode>("default");
  const [activeSemantic, setActiveSemantic] = useState<{
    claimId: string;
    action: "preview" | "open_run";
    runId: string | null;
    nonce: number;
  } | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [expandedHistoryClaimId, setExpandedHistoryClaimId] = useState<string | null>(null);
  const [repoPathInput, setRepoPathInput] = useState<string>(sessionPathForRepo ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState<{
    count: number;
    targetCommit: string;
    reviewIds: string[];
  } | null>(null);
  const [conflictInfo, setConflictInfo] = useState<{
    message: string;
    details: { conflictClaimIds?: string[]; reason?: string } | null;
  } | null>(null);
  const [submitError, setSubmitError] = useState<ApiError | Error | null>(null);

  useEffect(() => {
    setRecallMode(defaultMode);
  }, [defaultMode]);

  useEffect(() => {
    setStatusFilter(initialStatus);
  }, [initialStatus, unitIdFilter]);

  useEffect(() => {
    if (sessionPathForRepo) {
      setRepoPathInput(sessionPathForRepo);
    }
  }, [sessionPathForRepo, repoId]);

  // Clear stale selections, semantic preview panel & error banners whenever scope/filter/pair changes.
  useEffect(() => {
    setSelectedIds([]);
    setActiveSemantic(null);
    setConflictInfo(null);
    setSubmitError(null);
    setSubmitSuccess(null);
  }, [repoId, recallMode, base, head, unitIdFilter, statusFilter]);

  const effectiveMode = allowModeSwitch ? recallMode : defaultMode;
  const recallQuery = useKnowledgeRecallQuery(
    repoId,
    {
      mode: effectiveMode,
      base,
      head,
      unitId: unitIdFilter,
      status: statusFilter,
      includeSemantic: true,
    },
    Boolean(repoId && head),
  );

  const recall = recallQuery.data ?? null;
  const sortedItems = useMemo(
    () => (recall ? sortRecallItemsByRecommendation(recall.items, sortMode) : []),
    [recall, sortMode],
  );

  const conflictSet = useMemo(
    () => new Set(conflictInfo?.details?.conflictClaimIds ?? []),
    [conflictInfo],
  );

  const reviewableItems = useMemo(() => {
    if (!recall) return [];
    return recall.items.filter((item) => canSelectRecallItem(item, recall.targetSnapshotId));
  }, [recall]);

  const toggleItem = (claimId: string) => {
    setSubmitSuccess(null);
    setSubmitError(null);
    setSelectedIds((prev) =>
      prev.includes(claimId) ? prev.filter((id) => id !== claimId) : [...prev, claimId],
    );
  };

  const handleSubmitReviews = async () => {
    if (!repoId || !recall) return;
    setSubmitting(true);
    setSubmitError(null);
    setConflictInfo(null);
    setSubmitSuccess(null);
    try {
      const requestId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const payload = buildReviewBatchPayload({
        repoPath: repoPathInput,
        recall,
        selectedClaimIds: selectedIds,
        requestId,
      });
      const result = await submitKnowledgeReviewBatch(repoId, payload);
      onSaveSessionPath(repoId, payload.repoPath);
      setSelectedIds([]);
      setSubmitSuccess({
        count: result.items.length,
        targetCommit: recall.targetCommit,
        reviewIds: result.items.map((r) => r.reviewId),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.knowledgeAll(repoId) });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "REVIEW_CONFLICT") {
        setConflictInfo({
          message: err.message,
          details: err.body.details ?? null,
        });
        setSelectedIds([]);
        void recallQuery.refetch();
      } else {
        setSubmitError(err instanceof Error ? err : new Error("审阅提交失败"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const dirtyChanges =
    submitError instanceof ApiError && submitError.code === "DIRTY_TREE"
      ? Object.entries(submitError.body.changes ?? submitError.body.details?.changes ?? {}).filter(
          ([, count]) => typeof count === "number" && count > 0,
        )
      : [];

  return (
    <div data-testid="knowledge-recall-view" className="flex min-h-0 flex-1 flex-col bg-stage">
      {/* Mode & Status Controls */}
      <div className="border-b border-hairline bg-surface p-2.5 space-y-2 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {allowModeSwitch ? (
            <div className="inline-flex rounded-lg border border-hairline bg-subtle p-0.5 text-[10px]">
              <button
                type="button"
                data-testid="recall-mode-explicit"
                onClick={() => setRecallMode("explicit")}
                className={`cm-pressable rounded-md px-2 py-0.5 ${
                  effectiveMode === "explicit"
                    ? "bg-surface text-ink font-medium cm-shadow-control"
                    : "text-muted hover:text-ink"
                }`}
              >
                所选版本对
              </button>
              <button
                type="button"
                data-testid="recall-mode-personal"
                onClick={() => setRecallMode("personal")}
                className={`cm-pressable rounded-md px-2 py-0.5 ${
                  effectiveMode === "personal"
                    ? "bg-surface text-ink font-medium cm-shadow-control"
                    : "text-muted hover:text-ink"
                }`}
              >
                按个人基线
              </button>
            </div>
          ) : (
            <span className="font-semibold text-ink">个人基线预览</span>
          )}

          {recall && (
            <span
              data-testid="recall-header-meta"
              data-is-current={recall.isCurrent ? "true" : "false"}
              data-repo-generation={recall.repoGeneration}
              className="font-mono text-[10px] cm-tabular text-muted"
            >
              {recall.targetCommit.slice(0, 7)} · G{recall.repoGeneration} ·{" "}
              {recall.isCurrent ? "当前可审阅" : "历史只读"}
            </span>
          )}
        </div>

        {/* Status filter pills + Sort toggle */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap gap-1">
            {STATUS_FILTERS.map((opt) => {
              const count = recall
                ? opt.id === "all"
                  ? recall.counts.total
                  : recall.counts[opt.id]
                : null;
              const active = statusFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`recall-status-${opt.id}`}
                  onClick={() => setStatusFilter(opt.id)}
                  className={`rounded-md border px-1.5 py-0.5 text-[10px] ${
                    active
                      ? "border-accent-border bg-accent-tint text-accent font-medium"
                      : "border-hairline bg-stage text-muted hover:text-ink"
                  }`}
                >
                  {opt.label}
                  {count !== null && <span className="ml-1 font-mono cm-tabular">({count})</span>}
                </button>
              );
            })}
          </div>
          <div className="inline-flex rounded-md border border-hairline bg-subtle p-0.5 text-[9px]">
            <button
              type="button"
              data-testid="recall-sort-default"
              onClick={() => setSortMode("default")}
              className={`rounded px-1.5 py-0.5 ${
                sortMode === "default" ? "bg-surface text-ink font-medium cm-shadow-control" : "text-muted hover:text-ink"
              }`}
            >
              3A 顺序
            </button>
            <button
              type="button"
              data-testid="recall-sort-recommended"
              onClick={() => setSortMode("recommended")}
              className={`rounded px-1.5 py-0.5 ${
                sortMode === "recommended" ? "bg-surface text-accent font-medium cm-shadow-control" : "text-muted hover:text-ink"
              }`}
            >
              按建议阅读
            </button>
          </div>
        </div>

        {unitIdFilter && (
          <div
            data-testid="recall-unit-filter-chip"
            className="flex items-center justify-between gap-2 rounded-md border border-accent-border bg-accent-tint px-2 py-1 text-[10px] text-accent"
          >
            <span className="truncate font-mono cm-tabular">限定单元：{unitIdFilter.slice(0, 12)}</span>
            {onClearUnitFilter && (
              <button
                type="button"
                onClick={onClearUnitFilter}
                className="cm-pressable shrink-0 rounded border border-accent-border bg-surface px-1.5 py-0.5 text-accent hover:bg-subtle"
              >
                显示全部单元
              </button>
            )}
          </div>
        )}

        {recall && recall.excludedNoBaselineCount > 0 && effectiveMode === "explicit" && (
          <div
            data-testid="recall-excluded-count"
            className="rounded-md border border-hairline bg-stage px-2 py-1 text-[10px] text-muted cm-tabular"
          >
            另有 {recall.excludedNoBaselineCount} 条主张在所选 base 快照无真实审阅/创作绑定，已排除（可切换「按个人基线」查看）。
          </div>
        )}
      </div>

      {/* Scrollable Recall Items */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5 space-y-2">
        {!repoId || !head ? (
          <div className="p-4 text-center text-xs text-faint">请先选择仓库与快照。</div>
        ) : recallQuery.isLoading ? (
          <div data-testid="recall-loading" className="p-4 text-center text-xs text-muted">
            正在按确定性规则评估知识主张...
          </div>
        ) : recallQuery.isError ? (
          <div data-testid="recall-error" className="p-2 text-xs text-danger">
            {isResourceBusyError(recallQuery.error) ? (
              <ResourceBusyNotice
                retrying={recallQuery.isFetching}
                detail={recallQuery.error.message}
                onRetry={() => void recallQuery.refetch()}
              />
            ) : (
              <div className="p-1">召回查询失败：{recallQuery.error.message}</div>
            )}
          </div>
        ) : !recall || recall.items.length === 0 ? (
          <div
            data-testid="recall-empty"
            data-attention-count={recall?.counts.attention ?? 0}
            className="rounded-lg border border-hairline bg-surface p-4 text-center text-xs text-muted space-y-1.5"
          >
            <div>当前筛选条件下无匹配的知识主张。</div>
            {recall && recall.counts.total > 0 && statusFilter !== "all" && (
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className="text-[11px] text-accent underline"
              >
                查看全部 {recall.counts.total} 条主张
              </button>
            )}
          </div>
        ) : (
          sortedItems.map((item) => {
            const selectable = canSelectRecallItem(item, recall.targetSnapshotId);
            const checked = selectedIds.includes(item.claimId);
            const isConflicted = conflictSet.has(item.claimId);
            const historyOpen = expandedHistoryClaimId === item.claimId;
            const semanticSummary = item.semantic ?? null;
            const semanticOpen = activeSemantic?.claimId === item.claimId;
            return (
              <article
                key={item.claimId}
                data-testid="recall-item"
                data-claim-id={item.claimId}
                data-claim-version-id={item.claimVersionId}
                data-evidence-status={item.evidenceStatus}
                data-review-state={item.reviewState}
                data-can-review={selectable ? "true" : "false"}
                data-conflict={isConflicted ? "true" : "false"}
                data-semantic-status={semanticSummary?.status ?? ""}
                data-semantic-priority={semanticSummary?.effectivePriority ?? ""}
                className={`rounded-lg border p-2.5 space-y-2 ${
                  isConflicted
                    ? "border-danger bg-danger-tint ring-1 ring-danger-border"
                    : checked
                      ? "border-accent bg-accent-tint"
                      : "border-hairline bg-surface"
                }`}
              >
                {/* Header: Checkbox + Independent Review State & Evidence Status */}
                <div className="flex items-start justify-between gap-2">
                  <label className="flex items-start gap-2 cursor-pointer select-none min-w-0 flex-1">
                    <input
                      type="checkbox"
                      data-testid="recall-item-checkbox"
                      data-claim-id={item.claimId}
                      checked={checked}
                      disabled={!selectable}
                      onChange={() => selectable && toggleItem(item.claimId)}
                      title={selectable ? "勾选以确认本次展示的主张与证据" : formatReviewBlockLabel(item.reviewBlockedReason)}
                      className="cm-checkbox mt-0.5"
                    />
                    <span className="text-xs font-medium text-ink whitespace-pre-wrap break-words">
                      {item.text}
                    </span>
                  </label>
                </div>

                {/* Two Independent Status Axes */}
                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span
                    data-testid="recall-evidence-badge"
                    className={`rounded border px-1.5 py-0.25 font-medium ${statusTone(item.evidenceStatus)}`}
                  >
                    {formatEvidenceStatusLabel(item.evidenceStatus)}
                  </span>
                  <span
                    data-testid="recall-review-badge"
                    className="rounded border border-hairline bg-stage px-1.5 py-0.25 font-mono cm-tabular text-muted"
                  >
                    {item.reviewState === "reviewed" && item.latestReview
                      ? `已审阅于 ${item.latestReview.reviewedCommit.slice(0, 7)} (${item.latestReview.reviewedAt.slice(0, 10)})`
                      : "未审阅"}
                  </span>
                  <span className="font-mono cm-tabular text-faint">
                    基线 {item.baselineSnapshotId.slice(0, 8)}
                  </span>
                  {semanticSummary && (
                    <span
                      data-testid="recall-semantic-badge"
                      data-semantic-status={semanticSummary.status}
                      className={`rounded border px-1.5 py-0.25 text-[9px] font-medium ${
                        semanticSummary.status === "ready"
                          ? "border-accent-border bg-accent-tint text-accent"
                          : semanticSummary.status === "fallback"
                            ? "border-warn-border bg-warn-tint text-warn"
                            : semanticSummary.status === "superseded"
                              ? "border-hairline bg-stage text-faint"
                              : "border-accent-border bg-stage text-accent"
                      }`}
                    >
                      {semanticSummary.status === "ready"
                        ? `AI: ${formatPriorityLabel(semanticSummary.effectivePriority)}`
                        : semanticSummary.status === "fallback"
                          ? `AI 降级 (${formatFallbackReason(semanticSummary.fallbackReason)})`
                          : semanticSummary.status === "superseded"
                            ? "历史 AI 卡已过时"
                            : "AI 复核运行中"}
                    </span>
                  )}
                </div>

                {!selectable && (
                  <div
                    data-testid="recall-blocked-reason"
                    className="rounded-md border border-warn-border bg-warn-tint px-2 py-1 text-[10px] text-warn"
                  >
                    {formatReviewBlockLabel(item.reviewBlockedReason)}
                  </div>
                )}

                {/* Mapped Bindings */}
                <div className="space-y-1">
                  {item.mappedBindings.map((mb, idx) => {
                    const activeRef = mb.target ?? mb.source;
                    const blocked =
                      mb.source.availability === "blocked" || mb.target?.availability === "blocked";
                    return (
                      <div
                        key={`${mb.role}:${mb.source.evidenceId}:${idx}`}
                        data-testid="recall-binding-row"
                        data-role={mb.role}
                        data-mapping-status={mb.mappingStatus}
                        data-availability={activeRef.availability}
                        className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-hairline bg-stage px-2 py-1 text-[10px]"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 font-mono text-[9px] text-faint">
                            {formatRoleLabel(mb.role)}
                          </span>
                          {mb.role === "test" && (
                            <span
                              data-testid="test-evidence-disclaimer"
                              className="shrink-0 rounded border border-hairline bg-surface px-1 py-0.25 text-[9px] text-muted"
                            >
                              测试源码 · 执行状态未知
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenEvidenceRef?.(activeRef, item.text)}
                            className="truncate font-mono cm-tabular text-accent hover:underline text-left"
                            title={`${activeRef.path}:${activeRef.range.startLineNumber}`}
                          >
                            {activeRef.path}:{activeRef.range.startLineNumber}
                          </button>
                        </div>
                        <div className="flex shrink-0 items-center gap-1 font-mono text-[9px]">
                          <span className="text-faint">
                            {formatMappingStatusLabel(mb.mappingStatus)}
                          </span>
                          {blocked && (
                            <span className="rounded border border-warn-border bg-warn-tint px-1 py-0.25 text-warn">
                              受限 409
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Deterministic Reasons */}
                {item.reasons.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-medium text-muted">
                      召回理由（点击查看对应版本 Diff / 调用点）：
                    </div>
                    {item.reasons.map((reason, idx) => (
                      <button
                        key={`${reason.ruleCode}:${reason.changeId ?? "none"}:${reason.depth ?? "d"}:${idx}`}
                        type="button"
                        data-testid="recall-reason-btn"
                        data-rule-code={reason.ruleCode}
                        data-object-kind={reason.objectKind}
                        data-impact-available={reason.impactAvailable ? "true" : "false"}
                        data-side={reason.side}
                        data-new-line={reason.new?.range.startLineNumber ?? ""}
                        data-old-line={reason.old?.range.startLineNumber ?? ""}
                        onClick={() => onInspectReason(reason, item)}
                        className="w-full rounded-md border border-hairline bg-stage px-2 py-1.5 text-left text-[10px] hover:border-accent-border"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="font-medium text-warn">
                            {formatRuleCode(reason.ruleCode)}
                            {reason.depth !== null ? ` (D${reason.depth})` : ""}
                          </span>
                          <span className="font-mono text-[9px] cm-tabular text-faint">
                            {reason.old ? `旧 L${reason.old.range.startLineNumber}` : "旧 —"}
                            {" → "}
                            {reason.new ? `新 L${reason.new.range.startLineNumber}` : "新 —"}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[9px] text-muted">
                          <span className="truncate">
                            {(reason.new ?? reason.old)?.path ?? reason.objectKind}
                          </span>
                          <span className="shrink-0 text-faint">
                            {reason.impactAvailable ? "含影响图" : reason.missingReason ?? "仅源码证据"}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}

                {/* Per-item Actions */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-1.5 text-[10px]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="claim-semantic-preview-btn"
                      data-claim-id={item.claimId}
                      onClick={() =>
                        setActiveSemantic({
                          claimId: item.claimId,
                          action: "preview",
                          runId: null,
                          nonce: Date.now(),
                        })
                      }
                      className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-1.5 py-0.5 text-accent hover:bg-accent-tint-strong"
                    >
                      预览 AI 复核
                    </button>
                    {onInvestigateRecallItem && (
                      <button
                        type="button"
                        data-testid="recall-investigate-btn"
                        data-claim-id={item.claimId}
                        onClick={() => onInvestigateRecallItem(item, recall.targetSnapshotId)}
                        className="cm-pressable rounded-md border border-hairline-strong bg-stage px-1.5 py-0.5 text-ink hover:border-accent-border hover:text-accent"
                      >
                        调查
                      </button>
                    )}
                    {semanticSummary && (
                      <button
                        type="button"
                        data-testid="claim-semantic-open-btn"
                        data-claim-id={item.claimId}
                        data-run-id={semanticSummary.runId}
                        onClick={() =>
                          setActiveSemantic({
                            claimId: item.claimId,
                            action: "open_run",
                            runId: semanticSummary.runId,
                            nonce: Date.now(),
                          })
                        }
                        className="cm-pressable rounded-md border border-hairline-strong bg-stage px-1.5 py-0.5 text-ink hover:border-accent-border"
                      >
                        查看 AI 卡片
                      </button>
                    )}
                    {onStartEditClaim && (
                      <button
                        type="button"
                        data-testid="recall-edit-claim-btn"
                        data-claim-id={item.claimId}
                        onClick={() => onStartEditClaim(item)}
                        className="text-accent hover:underline"
                      >
                        编辑新版
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="recall-history-btn"
                      onClick={() =>
                        setExpandedHistoryClaimId(historyOpen ? null : item.claimId)
                      }
                      className="text-muted hover:text-ink"
                    >
                      {historyOpen ? "收起历史" : "版本历史"}
                    </button>
                  </div>
                  <span className="font-mono text-[9px] cm-tabular text-faint">
                    digest {item.displayDigest.slice(0, 8)}
                  </span>
                </div>

                {semanticOpen && repoId && head && activeSemantic && (
                  <SemanticPanel
                    repoId={repoId}
                    subject={{
                      kind: "claim",
                      unitId: item.unitId,
                      claimId: item.claimId,
                      claimVersionId: item.claimVersionId,
                      head,
                      base: effectiveMode === "explicit" ? base : null,
                      displayDigest: item.displayDigest,
                    }}
                    subjectKey={`${repoId}:${effectiveMode}:${base ?? ""}:${head}:${item.claimId}:${activeSemantic.nonce}`}
                    initialRunId={activeSemantic.runId}
                    autoAction={activeSemantic.action}
                    onClose={() => setActiveSemantic(null)}
                    onInspectCitation={(citation) => onInspectSemanticCitation?.(citation)}
                    onOpenAiSettings={onOpenAiSettings}
                    onRunSettled={() => {
                      void queryClient.invalidateQueries({
                        queryKey: queryKeys.knowledgeAll(repoId),
                      });
                    }}
                  />
                )}

                {historyOpen && repoId && (
                  <ClaimHistorySubpanel repoId={repoId} claimId={item.claimId} />
                )}
              </article>
            );
          })
        )}
      </div>

      {/* Batch Review Confirmation Footer */}
      {recall && (
        <div
          data-testid="review-submit-bar"
          className="shrink-0 border-t border-hairline bg-surface p-2.5 space-y-2 text-[11px]"
        >
          {submitSuccess && (
            <div
              data-testid="review-submit-success"
              data-review-ids={submitSuccess.reviewIds.join(",")}
              className="rounded-md border border-ok-border bg-ok-tint px-2.5 py-1.5 text-ink cm-tabular"
            >
              已审阅推进 <span className="font-mono font-semibold text-ok">{submitSuccess.count}</span> 条主张至{" "}
              <span className="font-mono text-ok">{submitSuccess.targetCommit.slice(0, 7)}</span>。
            </div>
          )}

          {conflictInfo && (
            <div
              data-testid="review-conflict-banner"
              data-conflict-reason={conflictInfo.details?.reason ?? ""}
              data-conflict-claim-ids={(conflictInfo.details?.conflictClaimIds ?? []).join(",")}
              className="rounded-md border border-danger-border bg-danger-tint px-2.5 py-1.5 text-ink space-y-1"
            >
              <div className="font-mono font-semibold text-danger">
                409 REVIEW_CONFLICT · {formatConflictReason(conflictInfo.details?.reason)}
              </div>
              <div>{conflictInfo.message}</div>
              {conflictInfo.details?.conflictClaimIds && conflictInfo.details.conflictClaimIds.length > 0 && (
                <div className="font-mono text-[10px] cm-tabular text-danger">
                  冲突主张：{conflictInfo.details.conflictClaimIds.map((id) => id.slice(0, 8)).join(", ")}
                  （已清除过时勾选并刷新预览）
                </div>
              )}
            </div>
          )}

          {submitError && (
            <div
              data-testid="review-submit-error"
              data-error-code={submitError instanceof ApiError ? submitError.code : "ERROR"}
              className={
                isResourceBusyError(submitError)
                  ? ""
                  : "rounded-md border border-danger-border bg-danger-tint px-2.5 py-1.5 text-ink space-y-1"
              }
            >
              {isResourceBusyError(submitError) ? (
                <ResourceBusyNotice
                  compact
                  retrying={submitting}
                  detail={submitError.message}
                  onRetry={() => void handleSubmitReviews()}
                />
              ) : (
                <>
                  <div className="font-mono font-semibold text-danger">
                    {submitError instanceof ApiError ? submitError.code : "ERROR"}
                  </div>
                  <div>{submitError.message}</div>
                  {dirtyChanges.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {dirtyChanges.map(([cat, count]) => (
                        <span
                          key={cat}
                          className="rounded border border-danger-border bg-surface px-1.5 py-0.25 font-mono text-[10px] cm-tabular text-danger"
                        >
                          {DIRTY_LABELS[cat] ?? cat}: {count}
                        </span>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {recall.isCurrent ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[10px] text-muted cm-tabular">
                <span>
                  已选 {selectedIds.length} / 可审阅 {reviewableItems.length} 条
                </span>
                <span>需干净当前 HEAD 校验</span>
              </div>
              <input
                type="text"
                data-testid="review-repo-path-input"
                aria-label="本机干净仓库绝对路径"
                placeholder="/abs/path/to/clean-repo (仅存当前浏览器会话)"
                value={repoPathInput}
                onChange={(e) => setRepoPathInput(e.target.value)}
                className="w-full rounded-md border border-hairline-strong bg-stage px-2 py-1 font-mono text-[11px] text-ink placeholder:text-faint focus:border-accent focus:outline-none"
              />
              <button
                type="button"
                data-testid="review-submit-btn"
                disabled={
                  submitting || selectedIds.length === 0 || !repoPathInput.trim().startsWith("/")
                }
                onClick={() => void handleSubmitReviews()}
                className="cm-pressable w-full rounded-md bg-accent py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {submitting
                  ? "校验干净工作区并提交审阅..."
                  : `确认审阅已勾选主张 (${selectedIds.length})`}
              </button>
            </div>
          ) : (
            <div className="text-[10px] text-faint">
              当前目标快照非仓库 current，仅支持只读回顾；切换至当前快照后可勾选推进个人审阅基线。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
