import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { GraphNode } from "../../api/types";

export interface SymbolNodeData extends Record<string, unknown> {
  symbol: GraphNode;
  isRoot: boolean;
  isSelected: boolean;
  isDimmed?: boolean;
  isExpanded: boolean;
  remainingExpandable: number;
  expanding: boolean;
  onExpand: (symbolId: string) => void;
  onRefocus: (symbolId: string) => void;
  onInspectObservations: (symbol: GraphNode) => void;
}

export type SymbolFlowNode = Node<SymbolNodeData, "symbolNode">;

export function CustomNode({ data }: NodeProps<SymbolFlowNode>) {
  const {
    symbol,
    isRoot,
    isSelected,
    isDimmed = false,
    remainingExpandable,
    expanding,
    onExpand,
    onRefocus,
    onInspectObservations,
  } = data;

  const isCallback = symbol.kind === "anonymous_callback";

  return (
    <div
      data-testid="graph-node"
      data-symbol-id={symbol.id}
      data-symbol-kind={symbol.kind}
      data-is-root={isRoot ? "true" : "false"}
      className={`w-[272px] rounded-xl border px-3 py-2.5 transition-[opacity,border-color,box-shadow] duration-200 ${
        isDimmed ? "opacity-45 hover:opacity-100" : ""
      } ${
        isSelected
          ? "cm-optical-top border-accent bg-surface cm-shadow-node-active ring-1 ring-accent-border"
          : isRoot
            ? "cm-optical-top border-accent-border bg-surface cm-shadow-control"
            : isCallback
              ? "border-dashed border-hairline-strong bg-stage hover:border-ink/40"
              : "border-hairline-strong bg-surface hover:border-ink/35"
      }`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className={`!h-2 !w-2 !border-2 !border-surface ${
          isSelected || isRoot ? "!bg-accent" : "!bg-faint"
        }`}
      />
      <Handle
        type="source"
        position={Position.Right}
        className={`!h-2 !w-2 !border-2 !border-surface ${
          isSelected || isRoot ? "!bg-accent" : "!bg-faint"
        }`}
      />

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {(isRoot || isSelected) && (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                aria-hidden="true"
              />
            )}
            <div
              className={`truncate font-mono text-xs font-semibold ${
                isSelected ? "text-accent" : "text-ink"
              }`}
              title={symbol.label}
            >
              {symbol.label}
            </div>
          </div>
          {symbol.containerName && (
            <div className="truncate text-[10px] text-muted" title={symbol.containerName}>
              in {symbol.containerName}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {symbol.routeRole && (
            <span className="rounded border border-ok-border bg-ok-tint px-1.5 py-0.5 font-mono text-[9px] font-medium text-ok">
              {symbol.routeRole}
            </span>
          )}
          <span
            className={`font-mono text-[9px] ${
              isCallback ? "italic text-muted" : "text-faint"
            }`}
          >
            {symbol.kind}
          </span>
        </div>
      </div>

      <div className="mt-1 flex items-center justify-between gap-2 text-[10px]">
        <span className="truncate font-mono cm-tabular text-muted" title={symbol.path}>
          {symbol.path}:{symbol.declRange.startLineNumber}
        </span>
        {symbol.packageId && (
          <span className="shrink-0 truncate max-w-[115px] font-mono text-faint" title={symbol.packageId}>
            {symbol.packageId}
          </span>
        )}
      </div>

      <div className="mt-2 flex items-center justify-between gap-1 border-t border-hairline pt-1.5 text-[10px]">
        <span className="font-mono cm-tabular text-faint">
          in:{symbol.inDegree} out:{symbol.outDegree}
        </span>
        <div className="flex items-center gap-1">
          {remainingExpandable > 0 && (
            <button
              type="button"
              data-testid="expand-node-btn"
              data-symbol-id={symbol.id}
              disabled={expanding}
              onClick={(e) => {
                e.stopPropagation();
                onExpand(symbol.id);
              }}
              className="nodrag cm-pressable rounded-md border border-accent-border bg-accent-tint px-1.5 py-0.5 font-mono text-[10px] cm-tabular font-medium text-accent hover:bg-accent-tint-strong disabled:opacity-45"
            >
              {expanding ? "..." : `展开 +${remainingExpandable}`}
            </button>
          )}
          {!isRoot && (
            <button
              type="button"
              data-testid="refocus-node-btn"
              data-symbol-id={symbol.id}
              onClick={(e) => {
                e.stopPropagation();
                onRefocus(symbol.id);
              }}
              className="nodrag cm-pressable rounded-md border border-hairline-strong bg-stage px-1.5 py-0.5 text-[10px] text-ink hover:bg-subtle"
            >
              聚焦
            </button>
          )}
          <button
            type="button"
            data-testid="node-observations-btn"
            data-symbol-id={symbol.id}
            onClick={(e) => {
              e.stopPropagation();
              onInspectObservations(symbol);
            }}
            className="nodrag cm-pressable rounded-md border border-hairline-strong bg-stage px-1.5 py-0.5 text-[10px] text-muted hover:text-ink hover:bg-subtle"
          >
            观察
          </button>
        </div>
      </div>
    </div>
  );
}
