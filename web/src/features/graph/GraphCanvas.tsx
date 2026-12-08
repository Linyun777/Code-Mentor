import { lazy, Suspense, useEffect, useState } from "react";
import type { EdgeKind, GraphDepth, GraphDirection, GraphEdge, GraphNode } from "../../api/types";
import { EmptyVernier } from "../../components/EmptyVernier";
import type { CanvasGraphState } from "./graphModel";

const LazyGraphFlowCanvas = lazy(() => import("./GraphFlowCanvas"));

const EDGE_KINDS: EdgeKind[] = ["call", "construct", "render", "import", "reexport", "callback"];
const DEPTH_OPTIONS: GraphDepth[] = [1, 2, 3];

export interface GraphFilterState {
  direction: GraphDirection;
  depth: GraphDepth;
  crossPackage: boolean;
  kinds: EdgeKind[];
}

interface GraphCanvasProps {
  snapshotId: string | null;
  canvas: CanvasGraphState | null;
  loading: boolean;
  error: Error | null;
  filters: GraphFilterState;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  expandingNodeId: string | null;
  fitViewToken: number;
  onChangeFilters: (next: GraphFilterState) => void;
  onSelectNode: (node: GraphNode) => void;
  onSelectEdge: (edge: GraphEdge) => void;
  onExpandNode: (symbolId: string) => void;
  onRefocusNode: (symbolId: string) => void;
  onResetExpansion: () => void;
  onOpenObservations: (symbol: GraphNode) => void;
  onInvestigateSymbol?: (symbol: GraphNode) => void;
  onFirstVisibleGraph?: () => void;
}

export function GraphCanvas({
  snapshotId,
  canvas,
  loading,
  error,
  filters,
  selectedNodeId,
  selectedEdgeId,
  expandingNodeId,
  fitViewToken,
  onChangeFilters,
  onSelectNode,
  onSelectEdge,
  onExpandNode,
  onRefocusNode,
  onResetExpansion,
  onOpenObservations,
  onInvestigateSymbol,
  onFirstVisibleGraph,
}: GraphCanvasProps) {
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const nodes = canvas?.nodes ?? [];
  const edges = canvas?.edges ?? [];
  const hasNonEmptyGraph = Boolean(snapshotId && canvas && nodes.length > 0 && !error);

  useEffect(() => {
    if (!hasNonEmptyGraph) {
      setLayoutError(null);
    }
  }, [hasNonEmptyGraph]);

  const toggleKind = (kind: EdgeKind) => {
    const exists = filters.kinds.includes(kind);
    if (exists && filters.kinds.length === 1) return;
    const nextKinds = exists
      ? filters.kinds.filter((item) => item !== kind)
      : [...filters.kinds, kind];
    onChangeFilters({ ...filters, kinds: nextKinds });
  };

  const activeTargetNode =
    nodes.find((node) => node.id === selectedNodeId) ??
    nodes.find((node) => node.id === canvas?.rootId) ??
    null;

  const hasTruncation =
    (canvas?.serverTruncationReasons.length ?? 0) > 0 ||
    (canvas?.localTruncationReasons.length ?? 0) > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-stage">
      {/* Graph Filter Toolbar — single calm precision strip without boxed clutter */}
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-hairline bg-surface px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Direction */}
          <div className="inline-flex rounded-lg border border-hairline bg-subtle p-0.5 text-[11px]">
            {(
              [
                ["in", "入边"],
                ["out", "出边"],
                ["both", "双向"],
              ] as const
            ).map(([dir, text]) => (
              <button
                key={dir}
                type="button"
                data-testid={`graph-dir-${dir}`}
                onClick={() => onChangeFilters({ ...filters, direction: dir })}
                className={`cm-pressable rounded-md px-2 py-0.5 ${
                  filters.direction === dir
                    ? "bg-surface text-ink font-medium cm-shadow-control"
                    : "text-muted hover:text-ink"
                }`}
              >
                {text}
              </button>
            ))}
          </div>

          {/* Call Depth */}
          <div
            role="group"
            aria-label="调用深度"
            data-testid="graph-depth-select"
            className="inline-flex items-center rounded-lg border border-hairline bg-subtle p-0.5 text-[11px]"
          >
            {DEPTH_OPTIONS.map((d) => (
              <button
                key={d}
                type="button"
                data-testid={`graph-depth-${d}`}
                aria-pressed={filters.depth === d}
                onClick={() => {
                  if (filters.depth !== d) {
                    onChangeFilters({ ...filters, depth: d });
                  }
                }}
                className={`cm-pressable rounded-md px-2 py-0.5 font-mono cm-tabular ${
                  filters.depth === d
                    ? "bg-surface text-ink font-medium cm-shadow-control"
                    : "text-muted hover:text-ink"
                }`}
              >
                {d} 层
              </button>
            ))}
          </div>

          {/* Cross Package (inline, no redundant outer box) */}
          <label className="flex items-center gap-1.5 text-[11px] text-muted hover:text-ink cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="graph-cross-package"
              checked={filters.crossPackage}
              onChange={(e) => onChangeFilters({ ...filters, crossPackage: e.target.checked })}
              className="cm-checkbox"
            />
            仅跨包
          </label>

          <span className="hidden sm:inline-block h-3.5 w-px bg-hairline" aria-hidden="true" />

          {/* Edge Kinds — borderless typographic vernier toggles */}
          <div className="flex flex-wrap items-center gap-2">
            {EDGE_KINDS.map((kind) => {
              const active = filters.kinds.includes(kind);
              return (
                <button
                  key={kind}
                  type="button"
                  data-testid={`graph-kind-${kind}`}
                  aria-pressed={active}
                  onClick={() => toggleKind(kind)}
                  className={`relative py-0.5 font-mono text-[10px] transition-colors ${
                    active
                      ? "font-medium text-accent"
                      : "text-faint hover:text-muted"
                  }`}
                >
                  {kind}
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 -bottom-0.5 h-[1.5px] rounded-full"
                      style={{ background: "linear-gradient(90deg, var(--accent-ice), var(--accent-cobalt))" }}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {canvas && (
            <span data-testid="graph-counts" className="font-mono text-[11px] cm-tabular text-faint">
              {nodes.length} 节点 · {edges.length} 边
            </span>
          )}
          {canvas && canvas.expandedIds.length > 1 && (
            <button
              type="button"
              data-testid="graph-reset-expansion"
              onClick={onResetExpansion}
              className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2 py-0.5 text-[11px] text-ink hover:bg-subtle"
            >
              重置展开
            </button>
          )}
          {activeTargetNode && onInvestigateSymbol && (
            <button
              type="button"
              data-testid="explore-investigate-btn"
              data-symbol-id={activeTargetNode.id}
              onClick={() => onInvestigateSymbol(activeTargetNode)}
              className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-tint-strong"
            >
              调查符号
            </button>
          )}
          {activeTargetNode && (
            <button
              type="button"
              data-testid="open-observations-btn"
              data-symbol-id={activeTargetNode.id}
              onClick={() => onOpenObservations(activeTargetNode)}
              className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2 py-0.5 text-[11px] text-muted hover:border-warn-border hover:text-warn"
            >
              未解析与冲突
            </button>
          )}
        </div>
      </div>

      {/* Banners */}
      {hasTruncation && canvas && (
        <div
          data-testid="graph-truncation-banner"
          className="border-b border-warn-border bg-warn-tint px-3 py-1.5 text-[11px] text-ink flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            当前图谱已触发裁剪上限（最多 200 节点 / 500 边）：
            {canvas.serverTruncationReasons.length > 0 &&
              ` 服务端=${canvas.serverTruncationReasons.join(",")}`}
            {canvas.localTruncationReasons.length > 0 &&
              ` 画布累积=${canvas.localTruncationReasons.join(",")}`}
            。可点击任意邻居节点的「聚焦」以该节点为新中心继续探索。
          </span>
        </div>
      )}

      {layoutError && (
        <div
          data-testid="graph-layout-error"
          className="border-b border-danger-border bg-danger-tint px-3 py-1.5 text-[11px] text-danger"
        >
          ELK 布局失败（{layoutError}），已保留现有坐标；仍可从右侧调用点列表访问全部站点。
        </div>
      )}

      {/* Main Canvas Area */}
      <div className="relative min-h-0 flex-1" data-testid="graph-canvas">
        {!snapshotId ? (
          <EmptyVernier
            title="选择或导入干净的 Git 仓库"
            subtitle="导入完成后可在左侧搜索符号并浏览跨包调用子图。"
          />
        ) : !canvas && loading ? (
          <div className="flex h-full items-center justify-center p-8 text-xs text-muted">
            正在加载调用子图...
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center p-8 text-xs text-danger">
            图谱查询失败：{error.message}
          </div>
        ) : !hasNonEmptyGraph || !canvas ? (
          <EmptyVernier
            title="等待聚焦符号"
            subtitle="在左侧符号导航中选中任意函数、类或方法，展示跨包调用关系。"
          />
        ) : (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center p-8 text-xs text-muted">
                正在加载图谱画布...
              </div>
            }
          >
            <LazyGraphFlowCanvas
              snapshotId={snapshotId}
              canvas={canvas}
              direction={filters.direction}
              selectedNodeId={selectedNodeId}
              selectedEdgeId={selectedEdgeId}
              expandingNodeId={expandingNodeId}
              fitViewToken={fitViewToken}
              onSelectNode={onSelectNode}
              onSelectEdge={onSelectEdge}
              onExpandNode={onExpandNode}
              onRefocusNode={onRefocusNode}
              onOpenObservations={onOpenObservations}
              onFirstVisibleGraph={onFirstVisibleGraph}
              onLayoutError={setLayoutError}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
