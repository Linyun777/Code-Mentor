import { useMemo, useRef, useState } from "react";
import { isResourceBusyError } from "../../api/resourceBusy";
import type {
  ComparisonSummaryResponse,
  HistoryItem,
  ImpactEdge,
  ImpactNode,
  ImpactResponse,
} from "../../api/types";
import { LAYOUT_BOUNDS } from "../../app/layoutSizes";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";
import { SplitHandle } from "../../components/SplitHandle";
import { hasZeroIndexedChanges, type DiffTarget } from "./changesModel";
import { DiffEvidencePanel } from "./DiffEvidencePanel";
import { ImpactGraphPanel } from "./ImpactGraphPanel";

const WARNING_LABELS: Record<string, string> = {
  missing_features: "部分快照缺少 Stage 2 特征（已降级为 unknown）",
  incompatible_features: "两侧快照特征版本不兼容",
  indexed_files_only: "旧快照无受控跟踪文件清单（仅比较已索引文件）",
  toolchain_changed: "两侧分析工具链版本发生变化",
  resolution_inputs_changed: "两侧依赖或解析输入指纹不同",
  coverage_changed: "两侧 Program 覆盖范围不同",
  rename_hints_unavailable: "该对提交的 Git 改名提示不可用",
};

export type ChangesPaneFocus = "split" | "impact" | "diff";

export interface ChangesWorkspaceProps {
  repoId: string | null;
  history: HistoryItem[];
  historyLoading: boolean;
  historyHasNextPage: boolean;
  historyFetchingNextPage: boolean;
  onLoadMoreHistory: () => void;
  base: string | null;
  head: string | null;
  onChangeBase: (snapshotId: string) => void;
  onChangeHead: (snapshotId: string) => void;
  onSwapPair: () => void;
  onTriggerRefresh: () => void;
  sessionPathForRepo: string | null;
  pendingComparisonPair: { base: string; head: string } | null;
  onSwitchToLatestComparison: () => void;
  summary: ComparisonSummaryResponse | null;
  summaryLoading: boolean;
  summaryError: Error | null;
  summaryRetrying?: boolean;
  onRetrySummary?: () => void;
  impactGraphKey: string;
  impact: ImpactResponse | null;
  impactLoading: boolean;
  impactError: Error | null;
  impactRetrying?: boolean;
  onRetryImpact?: () => void;
  nonImpactableNotice: string | null;
  impactDepth: number;
  selectedImpactNodeId: string | null;
  selectedImpactEdgeId: string | null;
  onChangeImpactDepth: (depth: number) => void;
  onSelectImpactNode: (node: ImpactNode) => void;
  onSelectImpactEdge: (edge: ImpactEdge, sourceLabel: string, targetLabel: string) => void;
  diffTarget: DiffTarget;
  selectedChangeId: string | null;
  onInvestigateSelectedChange?: () => void;
  impactRatio?: number;
  onChangeImpactRatio?: (next: number) => void;
  onResetImpactRatio?: () => void;
  paneFocus: ChangesPaneFocus;
  onChangePaneFocus: (next: ChangesPaneFocus) => void;
}

export function ChangesWorkspace({
  repoId,
  history,
  historyLoading,
  historyHasNextPage,
  historyFetchingNextPage,
  onLoadMoreHistory,
  base,
  head,
  onChangeBase,
  onChangeHead,
  onSwapPair,
  onTriggerRefresh,
  sessionPathForRepo,
  pendingComparisonPair,
  onSwitchToLatestComparison,
  summary,
  summaryLoading,
  summaryError,
  summaryRetrying = false,
  onRetrySummary,
  impactGraphKey,
  impact,
  impactLoading,
  impactError,
  impactRetrying = false,
  onRetryImpact,
  nonImpactableNotice,
  impactDepth,
  selectedImpactNodeId,
  selectedImpactEdgeId,
  onChangeImpactDepth,
  onSelectImpactNode,
  onSelectImpactEdge,
  diffTarget,
  selectedChangeId,
  onInvestigateSelectedChange,
  impactRatio: controlledImpactRatio,
  onChangeImpactRatio,
  onResetImpactRatio,
  paneFocus,
  onChangePaneFocus,
}: ChangesWorkspaceProps) {
  const historyMap = useMemo(() => {
    const map = new Map<string, HistoryItem>();
    for (const item of history) {
      map.set(item.snapshotId, item);
    }
    return map;
  }, [history]);

  const baseItem = base ? historyMap.get(base) : undefined;
  const headItem = head ? historyMap.get(head) : undefined;
  const baseCommit = summary?.baseCommit ?? baseItem?.commit ?? null;
  const headCommit = summary?.headCommit ?? headItem?.commit ?? null;

  const insufficientHistory = Boolean(repoId && !historyLoading && history.length < 2);
  const sameVersion = Boolean(base && head && base === head);
  const zeroIndexed = summary ? hasZeroIndexedChanges(summary.summary) : false;

  const baseConflicts = summary?.summary.base.contractConflictCount ?? 0;
  const headConflicts = summary?.summary.head.contractConflictCount ?? 0;

  const [localImpactRatio, setLocalImpactRatio] = useState<number>(LAYOUT_BOUNDS.changesImpactPct.default);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  const impactRatio = controlledImpactRatio ?? localImpactRatio;
  const setImpactRatio = onChangeImpactRatio ?? setLocalImpactRatio;
  const resetImpactRatio =
    onResetImpactRatio ?? (() => setLocalImpactRatio(LAYOUT_BOUNDS.changesImpactPct.default));

  return (
    <div data-testid="changes-workspace" className="flex min-h-0 flex-1 flex-col bg-stage">
      {/* Version Pair Control Bar */}
      <div
        data-testid="changes-control-bar"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface px-3 py-2 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <label htmlFor="changes-base-select" className="text-[11px] font-medium text-danger">
              基准 (base)
            </label>
            <select
              id="changes-base-select"
              data-testid="changes-base-select"
              value={base ?? ""}
              disabled={history.length === 0}
              onChange={(e) => e.target.value && onChangeBase(e.target.value)}
              className="cm-select rounded-md border border-hairline-strong bg-stage px-2 py-1 font-mono text-[11px] cm-tabular text-ink focus:border-accent focus:outline-none disabled:opacity-45"
            >
              {!base && <option value="">选择基准版本...</option>}
              {history.map((item) => (
                <option key={item.snapshotId} value={item.snapshotId}>
                  {item.commit.slice(0, 7)} · #{item.seq}
                  {item.current ? " (current)" : ""} · {item.snapshotId.slice(0, 8)}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            data-testid="swap-pair-btn"
            disabled={!base || !head}
            onClick={onSwapPair}
            title="交换基准与目标版本方向"
            className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2 py-1 font-mono text-[11px] text-ink hover:bg-subtle disabled:opacity-40"
          >
            ⇄ 交换方向
          </button>

          <div className="flex items-center gap-1.5">
            <label htmlFor="changes-head-select" className="text-[11px] font-medium text-ok">
              目标 (head)
            </label>
            <select
              id="changes-head-select"
              data-testid="changes-head-select"
              value={head ?? ""}
              disabled={history.length === 0}
              onChange={(e) => e.target.value && onChangeHead(e.target.value)}
              className="cm-select rounded-md border border-hairline-strong bg-stage px-2 py-1 font-mono text-[11px] cm-tabular text-ink focus:border-accent focus:outline-none disabled:opacity-45"
            >
              {!head && <option value="">选择目标版本...</option>}
              {history.map((item) => (
                <option key={item.snapshotId} value={item.snapshotId}>
                  {item.commit.slice(0, 7)} · #{item.seq}
                  {item.current ? " (current)" : ""} · {item.snapshotId.slice(0, 8)}
                </option>
              ))}
            </select>
          </div>

          {historyHasNextPage && (
            <button
              type="button"
              onClick={onLoadMoreHistory}
              disabled={historyFetchingNextPage}
              className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2 py-1 text-[10px] text-accent hover:bg-subtle disabled:opacity-45"
            >
              {historyFetchingNextPage ? "加载历史..." : "更多历史"}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {onInvestigateSelectedChange && (
            <button
              type="button"
              data-testid="changes-investigate-btn"
              disabled={!repoId || !base || !head || !selectedChangeId}
              onClick={onInvestigateSelectedChange}
              title={selectedChangeId ? "对当前已选变更发起只读调查" : "请先在左侧选中一条变更"}
              className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent-tint-strong disabled:opacity-40"
            >
              调查已选变更
            </button>
          )}
          <button
            type="button"
            data-testid="changes-refresh-btn"
            disabled={!repoId}
            onClick={onTriggerRefresh}
            className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-subtle disabled:opacity-40"
          >
            {sessionPathForRepo ? "刷新最新提交" : "输入路径刷新"}
          </button>
        </div>
      </div>

      {/* Non-Disruptive Refresh Banner */}
      {pendingComparisonPair && (
        <div
          data-testid="pending-comparison-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-ok-border bg-ok-tint px-3 py-1.5 text-[11px] text-ink"
        >
          <span className="cm-tabular">
            新版本快照已发布（
            <span className="font-mono text-ok">
              {pendingComparisonPair.base.slice(0, 8)} → {pendingComparisonPair.head.slice(0, 8)}
            </span>
            ），当前阅读视图保持不变。
          </span>
          <button
            type="button"
            data-testid="switch-latest-comparison-btn"
            onClick={onSwitchToLatestComparison}
            className="cm-pressable shrink-0 rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
          >
            切换到最新对比（旧 current → 新 current）
          </button>
        </div>
      )}

      {/* Insufficient History Banner */}
      {insufficientHistory && (
        <div
          data-testid="insufficient-history-notice"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-warn-border bg-warn-tint px-3 py-2 text-xs text-ink"
        >
          <span className="cm-tabular">
            该仓库当前仅有 {history.length} 份已保存的正式快照，尚无法对比版本差异。请在目标仓库切换到另一个干净提交后手动刷新。
          </span>
          <button
            type="button"
            onClick={onTriggerRefresh}
            className="cm-pressable shrink-0 rounded-md border border-warn-border bg-surface px-2.5 py-1 text-[11px] font-medium text-warn hover:bg-subtle"
          >
            手动刷新新提交
          </button>
        </div>
      )}

      {/* Comparison Summary & Warnings Strip */}
      {base && head && (
        <div
          data-testid="comparison-summary-strip"
          data-base={base}
          data-head={head}
          data-base-commit={baseCommit ?? ""}
          data-head-commit={headCommit ?? ""}
          className="border-b border-hairline bg-stage px-3 py-2 text-[11px] space-y-1.5"
        >
          {summaryLoading && !summary ? (
            <div data-testid="comparison-summary-loading" className="text-muted cm-tabular">
              正在按需计算有序版本对（{base.slice(0, 8)} → {head.slice(0, 8)}）的演进差量...
            </div>
          ) : summaryError ? (
            <div data-testid="comparison-summary-error" className="text-danger">
              {isResourceBusyError(summaryError) ? (
                <ResourceBusyNotice
                  compact
                  retrying={summaryRetrying}
                  detail={summaryError.message}
                  onRetry={onRetrySummary}
                />
              ) : (
                <>版本对比计算失败：{summaryError.message}</>
              )}
            </div>
          ) : summary ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono cm-tabular">
                  <span data-testid="summary-direction" className="font-semibold text-ink">
                    {summary.baseCommit.slice(0, 7)} → {summary.headCommit.slice(0, 7)}
                  </span>
                  <span data-testid="summary-files-count" className="text-muted">
                    文件 {summary.summary.files.total}
                  </span>
                  <span data-testid="summary-symbols-count" className="text-muted">
                    符号 {summary.summary.symbols.total}
                  </span>
                  <span data-testid="summary-edges-count" className="text-muted">
                    边 {summary.summary.edges.total}
                  </span>
                  <span data-testid="summary-sites-count" className="text-muted">
                    站点 {summary.summary.sites.total}
                  </span>
                  <span data-testid="summary-observations-count" className="text-muted">
                    观察 {summary.summary.observations.total}
                  </span>
                  <span
                    data-testid="summary-unknown-count"
                    className={summary.summary.unknown > 0 ? "text-warn font-medium" : "text-faint"}
                  >
                    未知 {summary.summary.unknown}
                  </span>
                  <span
                    data-testid="summary-ambiguous-count"
                    className={summary.summary.ambiguous > 0 ? "text-warn font-medium" : "text-faint"}
                  >
                    歧义 {summary.summary.ambiguous}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] cm-tabular text-faint">
                  <span>范围: {summary.summary.fileScope}</span>
                  {(baseConflicts > 0 || headConflicts > 0) && (
                    <span className="text-warn" title="跨 Program 推断契约冲突数">
                      契约冲突 {baseConflicts}/{headConflicts}
                    </span>
                  )}
                </div>
              </div>

              {summary.summary.warnings.length > 0 && (
                <div data-testid="comparison-warnings" className="flex flex-wrap gap-1.5">
                  {summary.summary.warnings.map((warning) => (
                    <span
                      key={warning}
                      className="rounded border border-warn-border bg-warn-tint px-1.5 py-0.5 text-[10px] text-warn"
                    >
                      {WARNING_LABELS[warning] ?? warning}
                    </span>
                  ))}
                </div>
              )}

              {zeroIndexed && (
                <div
                  data-testid="zero-indexed-changes-banner"
                  className="rounded-md border border-accent-border bg-accent-tint px-2.5 py-1.5 text-[11px] text-ink"
                >
                  当前索引范围内无变化
                  {sameVersion
                    ? "（所选版本相同，所有变更列表为空）。"
                    : summary.summary.files.total > 0
                      ? `（确定符号、边、站点与观察差量均为 0；左侧「文件」标签保留 ${summary.summary.files.total} 项非索引/跟踪文件变更）。`
                      : "（两侧已索引声明与调用关系完全一致）。"}
                </div>
              )}
            </>
          ) : null}
        </div>
      )}

      {/* Center Impact Graph + Resizable Divider + Right Dual-Side Diff/Evidence */}
      <div
        ref={splitContainerRef}
        className="flex min-h-0 flex-1 flex-col xl:flex-row"
      >
        <div
          className={`min-h-0 min-w-0 flex-col border-b border-hairline xl:border-b-0 ${
            paneFocus === "diff"
              ? "hidden"
              : paneFocus === "impact"
                ? "flex flex-1"
                : "flex flex-1 xl:flex-none"
          }`}
          style={paneFocus === "split" ? { flexBasis: `${impactRatio}%` } : undefined}
        >
          <ImpactGraphPanel
            graphKey={impactGraphKey}
            impact={impact}
            loading={impactLoading}
            error={impactError}
            retrying={impactRetrying}
            onRetry={onRetryImpact}
            nonImpactableNotice={nonImpactableNotice}
            depth={impactDepth}
            selectedNodeId={selectedImpactNodeId}
            selectedEdgeId={selectedImpactEdgeId}
            onChangeDepth={onChangeImpactDepth}
            onSelectNode={onSelectImpactNode}
            onSelectEdge={onSelectImpactEdge}
            expanded={paneFocus === "impact"}
            onToggleExpand={() =>
              onChangePaneFocus(paneFocus === "impact" ? "split" : "impact")
            }
          />
        </div>

        {paneFocus === "split" && (
          <SplitHandle
            testId="changes-split-resizer"
            ariaLabel="拖动调整影响图与双栏 Diff 宽度"
            value={impactRatio}
            min={LAYOUT_BOUNDS.changesImpactPct.min}
            max={LAYOUT_BOUNDS.changesImpactPct.max}
            direction={1}
            deltaToValue={(dx) => {
              const width = splitContainerRef.current?.getBoundingClientRect().width ?? 0;
              return width > 0 ? (dx / width) * 100 : 0;
            }}
            onChange={setImpactRatio}
            onReset={resetImpactRatio}
            responsiveClass="hidden xl:flex"
          />
        )}

        <div
          className={`min-h-0 min-w-0 flex-col bg-surface ${
            paneFocus === "impact" ? "hidden" : "flex flex-1"
          }`}
        >
          <DiffEvidencePanel
            target={diffTarget}
            baseCommit={baseCommit}
            headCommit={headCommit}
            expanded={paneFocus === "diff"}
            onToggleExpand={() =>
              onChangePaneFocus(paneFocus === "diff" ? "split" : "diff")
            }
          />
        </div>
      </div>
    </div>
  );
}
