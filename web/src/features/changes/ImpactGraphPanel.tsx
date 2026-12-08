import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { ApiError } from "../../api/client";
import { isResourceBusyError } from "../../api/resourceBusy";
import type { ComparisonSide, ImpactEdge, ImpactNode, ImpactResponse } from "../../api/types";
import { EmptyVernier } from "../../components/EmptyVernier";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";

const LazyImpactFlowCanvas = lazy(() => import("./ImpactFlowCanvas"));

function sideBadgeStyle(side: ComparisonSide): { badgeClass: string; labelPrefix: string } {
  if (side === "old") {
    return {
      badgeClass: "border-danger-border bg-danger-tint text-danger",
      labelPrefix: "旧删",
    };
  }
  if (side === "new") {
    return {
      badgeClass: "border-ok-border bg-ok-tint text-ok",
      labelPrefix: "新加",
    };
  }
  return {
    badgeClass: "border-accent-border bg-accent-tint text-accent",
    labelPrefix: "双侧",
  };
}

export interface ImpactGraphPanelProps {
  graphKey: string;
  impact: ImpactResponse | null;
  loading: boolean;
  error: Error | null;
  retrying?: boolean;
  onRetry?: () => void;
  nonImpactableNotice: string | null;
  depth: number;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  onChangeDepth: (depth: number) => void;
  onSelectNode: (node: ImpactNode) => void;
  onSelectEdge: (edge: ImpactEdge, sourceLabel: string, targetLabel: string) => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
}

export function ImpactGraphPanel({
  graphKey,
  impact,
  loading,
  error,
  retrying = false,
  onRetry,
  nonImpactableNotice,
  depth,
  selectedNodeId,
  selectedEdgeId,
  onChangeDepth,
  onSelectNode,
  onSelectEdge,
  expanded = false,
  onToggleExpand,
}: ImpactGraphPanelProps) {
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const nodes = impact?.nodes ?? [];
  const edges = impact?.edges ?? [];

  const api422Message =
    error instanceof ApiError && error.status === 422 ? error.message : null;
  const hasNonEmptyImpact = Boolean(
    impact && nodes.length > 0 && !nonImpactableNotice && !api422Message && !error,
  );

  useEffect(() => {
    if (!hasNonEmptyImpact) {
      setLayoutError(null);
    }
  }, [hasNonEmptyImpact]);

  const nodeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      map.set(node.id, node.new?.label ?? node.old?.label ?? node.id);
    }
    return map;
  }, [nodes]);

  return (
    <div data-testid="impact-graph-panel" className="flex min-h-0 flex-1 flex-col bg-stage">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold tracking-wide text-muted">
            反向调用影响子图
          </span>
          <div className="inline-flex rounded-lg border border-hairline bg-subtle p-0.5 text-[10px]">
            {[1, 2, 3].map((d) => (
              <button
                key={d}
                type="button"
                data-testid={`impact-depth-${d}`}
                onClick={() => onChangeDepth(d)}
                className={`cm-pressable rounded-md px-2 py-0.5 font-mono cm-tabular ${
                  depth === d
                    ? "bg-surface text-ink font-medium cm-shadow-control"
                    : "text-muted hover:text-ink"
                }`}
              >
                {d} 跳
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5 text-[10px]">
            <span className="rounded border border-dashed border-danger-border bg-danger-tint px-1.5 py-0.5 text-danger">
              旧侧删除
            </span>
            <span className="rounded border border-ok-border bg-ok-tint px-1.5 py-0.5 text-ok">
              新侧新增
            </span>
            <span className="rounded border border-accent-border bg-accent-tint px-1.5 py-0.5 text-accent">
              两侧保留
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {impact && (
            <span data-testid="impact-counts" className="font-mono text-[11px] cm-tabular text-faint">
              {nodes.length} 节点 · {edges.length} 边
            </span>
          )}
          {onToggleExpand && (
            <button
              type="button"
              data-testid="impact-expand-btn"
              onClick={onToggleExpand}
              className="cm-pressable hidden xl:inline-flex rounded-md border border-hairline-strong bg-stage px-2 py-0.5 text-[10px] text-muted hover:text-ink"
            >
              {expanded ? "恢复分栏" : "展开"}
            </button>
          )}
        </div>
      </div>

      {impact?.truncated && (
        <div
          data-testid="impact-truncation-banner"
          className="border-b border-warn-border bg-warn-tint px-3 py-1.5 text-[11px] text-ink"
        >
          反向影响子图已触发裁剪上限（{impact.truncationReasons.join(", ")}），可降低跳数或从更近的调用者聚焦检查。
        </div>
      )}

      {layoutError && (
        <div className="border-b border-danger-border bg-danger-tint px-3 py-1.5 text-[11px] text-danger">
          ELK 布局失败（{layoutError}），已使用网格坐标回退。
        </div>
      )}

      {/* Main Canvas */}
      <div className="relative min-h-0 flex-1" data-testid="impact-canvas">
        {nonImpactableNotice ? (
          <div
            data-testid="impact-non-impactable-notice"
            className="flex h-full items-center justify-center p-6 text-center text-xs text-ink"
          >
            <div className="max-w-md rounded-lg border border-warn-border bg-warn-tint px-4 py-3 text-warn">
              {nonImpactableNotice}
            </div>
          </div>
        ) : api422Message ? (
          <div
            data-testid="impact-422-notice"
            className="flex h-full items-center justify-center p-6 text-center text-xs text-ink"
          >
            <div className="max-w-md rounded-lg border border-warn-border bg-warn-tint px-4 py-3 text-warn">
              当前条目不支持反向调用影响追踪：{api422Message}
            </div>
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center p-6 text-xs text-danger">
            {isResourceBusyError(error) ? (
              <div className="w-full max-w-md">
                <ResourceBusyNotice
                  retrying={retrying}
                  detail={error.message}
                  onRetry={onRetry}
                />
              </div>
            ) : (
              <>影响查询失败：{error.message}</>
            )}
          </div>
        ) : loading && !impact ? (
          <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
            正在追踪双侧反向调用影响...
          </div>
        ) : !hasNonEmptyImpact || !impact ? (
          <EmptyVernier
            title="等待选择变更目标"
            subtitle="在左侧选中一个确定发生变化的符号或调用边，按旧/新两侧分别追溯反向调用影响。"
          />
        ) : (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
                正在加载影响图画布...
              </div>
            }
          >
            <LazyImpactFlowCanvas
              graphKey={graphKey}
              impact={impact}
              nodeLabelMap={nodeLabelMap}
              selectedNodeId={selectedNodeId}
              selectedEdgeId={selectedEdgeId}
              onSelectNode={onSelectNode}
              onSelectEdge={onSelectEdge}
              onLayoutError={setLayoutError}
            />
          </Suspense>
        )}
      </div>

      {/* Keyboard-Accessible Impact Callsite List */}
      {impact && edges.length > 0 && (
        <div
          data-testid="impact-site-list"
          className="max-h-36 shrink-0 overflow-y-auto border-t border-hairline bg-surface px-3 py-2"
        >
          <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold tracking-wide text-muted cm-tabular">
            <span>影响调用站点（{edges.length}）</span>
            <span className="font-normal text-faint">点击直达对应版本站点证据</span>
          </div>
          <div className="space-y-1">
            {edges.map((edge) => {
              const sourceLabel = nodeLabelMap.get(edge.source) ?? edge.source;
              const targetLabel = nodeLabelMap.get(edge.target) ?? edge.target;
              const site = edge.newSite ?? edge.oldSite;
              const styleInfo = sideBadgeStyle(edge.side);
              return (
                <button
                  key={edge.id}
                  type="button"
                  data-testid="impact-site-item"
                  data-edge-id={edge.id}
                  data-side={edge.side}
                  data-site-line={site?.range.startLineNumber ?? 0}
                  onClick={() => onSelectEdge(edge, sourceLabel, targetLabel)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1 text-left font-mono text-[10px] cm-tabular ${
                    edge.id === selectedEdgeId
                      ? "border-accent bg-accent-tint text-ink"
                      : "border-hairline bg-stage text-ink hover:border-hairline-strong"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`shrink-0 rounded border px-1 py-0.25 text-[9px] ${styleInfo.badgeClass}`}>
                      {styleInfo.labelPrefix}
                    </span>
                    <span className="truncate">
                      {sourceLabel} → {targetLabel}
                    </span>
                  </div>
                  {site && (
                    <span className="shrink-0 text-muted">
                      {site.path}:{site.range.startLineNumber}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
