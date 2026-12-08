import { useMemo, useState, type KeyboardEvent } from "react";
import type { GraphEdge, GraphNode } from "../../api/types";

interface CallsiteListProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedEdgeId: string | null;
  onSelectEdge: (edge: GraphEdge) => void;
}

export function CallsiteList({ nodes, edges, selectedEdgeId, onSelectEdge }: CallsiteListProps) {
  const [expanded, setExpanded] = useState(false);
  const nodeMap = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);

  const orderedEdges = useMemo(
    () =>
      [...edges].sort(
        (a, b) =>
          a.sitePath.localeCompare(b.sitePath) ||
          a.siteLine - b.siteLine ||
          a.id.localeCompare(b.id),
      ),
    [edges],
  );

  const selectedEdge = useMemo(
    () => (selectedEdgeId ? orderedEdges.find((edge) => edge.id === selectedEdgeId) ?? null : null),
    [orderedEdges, selectedEdgeId],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (orderedEdges.length === 0) return;
    const currentIndex = orderedEdges.findIndex((edge) => edge.id === selectedEdgeId);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = orderedEdges[Math.min(orderedEdges.length - 1, currentIndex + 1)];
      if (next) onSelectEdge(next);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = orderedEdges[Math.max(0, currentIndex <= 0 ? 0 : currentIndex - 1)];
      if (prev) onSelectEdge(prev);
    }
  };

  return (
    <section
      data-testid="callsite-list-panel"
      className={
        expanded
          ? orderedEdges.length > 0
            ? "flex max-h-[34%] min-h-[120px] flex-col border-b border-hairline bg-stage"
            : "flex shrink-0 flex-col border-b border-hairline bg-stage"
          : "shrink-0 border-b border-hairline bg-stage"
      }
    >
      <button
        type="button"
        data-testid="callsite-list-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={`flex w-full items-center justify-between gap-2 bg-surface px-3 py-1.5 text-left transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent ${
          expanded ? "border-b border-hairline" : ""
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-[10px] leading-none text-faint" aria-hidden="true">
            {expanded ? "▾" : "▸"}
          </span>
          <span className="shrink-0 text-[11px] font-semibold tracking-wide text-muted cm-tabular">
            当前画布调用点 ({orderedEdges.length})
          </span>
          {!expanded && selectedEdge && (
            <span
              className="truncate font-mono text-[10px] text-accent cm-tabular"
              title={`${selectedEdge.sitePath}:${selectedEdge.siteLine}`}
            >
              · {selectedEdge.sitePath.split("/").pop() ?? selectedEdge.sitePath}:{selectedEdge.siteLine}
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[10px] text-faint">
          {expanded && orderedEdges.length > 0 && <span>↑/↓ 键盘选择</span>}
          <span>{expanded ? "收起" : "展开"}</span>
        </span>
      </button>
      {expanded &&
        (orderedEdges.length === 0 ? (
          <div className="px-3 py-2 text-[11px] text-faint">当前图谱无可展示的确定调用点。</div>
        ) : (
          <ul
            role="listbox"
            tabIndex={0}
            aria-label="调用点列表"
            data-testid="callsite-list"
            onKeyDown={handleKeyDown}
            className="min-h-0 flex-1 overflow-y-auto divide-y divide-hairline focus:outline-none"
          >
            {orderedEdges.map((edge) => {
              const source = nodeMap.get(edge.source);
              const target = nodeMap.get(edge.target);
              const active = edge.id === selectedEdgeId;
              return (
                <li key={edge.id} role="option" aria-selected={active}>
                  <button
                    type="button"
                    data-testid="callsite-item"
                    data-edge-id={edge.id}
                    data-site-path={edge.sitePath}
                    data-site-line={edge.siteLine}
                    onClick={() => onSelectEdge(edge)}
                    className={`w-full px-3 py-1.5 text-left ${
                      active
                        ? "bg-accent-tint text-ink"
                        : "hover:bg-subtle text-ink"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {active && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                            aria-hidden="true"
                          />
                        )}
                        <span className={`truncate font-mono ${active ? "font-semibold text-accent" : "text-ink"}`}>
                          {source?.label ?? edge.source.slice(0, 8)} → {target?.label ?? edge.target.slice(0, 8)}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-faint">
                        {edge.kind}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] cm-tabular text-muted">
                      <span className="truncate">
                        {edge.sitePath}:{edge.siteLine}
                      </span>
                      <span className="shrink-0 text-faint">
                        {edge.programIds.length} prog
                      </span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        ))}
    </section>
  );
}
