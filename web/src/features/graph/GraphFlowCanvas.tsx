import "./flow.css";
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type EdgeTypes,
  type NodeTypes,
} from "@xyflow/react";
import { useEffect, useMemo, useRef } from "react";
import type { GraphDirection, GraphEdge, GraphNode } from "../../api/types";
import { useStageTheme } from "../../app/theme";
import { CustomEdge, type SiteFlowEdge } from "./CustomEdge";
import { CustomNode, type SymbolFlowNode } from "./CustomNode";
import {
  annotateParallelEdges,
  computeRemainingExpandable,
  type CanvasGraphState,
} from "./graphModel";
import { useElkLayout } from "./useElkLayout";

const nodeTypes: NodeTypes = { symbolNode: CustomNode };
const edgeTypes: EdgeTypes = { siteEdge: CustomEdge };

export interface GraphFlowCanvasProps {
  snapshotId: string;
  canvas: CanvasGraphState;
  direction: GraphDirection;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  expandingNodeId: string | null;
  fitViewToken: number;
  onSelectNode: (node: GraphNode) => void;
  onSelectEdge: (edge: GraphEdge) => void;
  onExpandNode: (symbolId: string) => void;
  onRefocusNode: (symbolId: string) => void;
  onOpenObservations: (symbol: GraphNode) => void;
  onFirstVisibleGraph?: () => void;
  onLayoutError?: (error: string | null) => void;
}

function GraphFlowCanvasInner({
  snapshotId,
  canvas,
  direction,
  selectedNodeId,
  selectedEdgeId,
  expandingNodeId,
  fitViewToken,
  onSelectNode,
  onSelectEdge,
  onExpandNode,
  onRefocusNode,
  onOpenObservations,
  onFirstVisibleGraph,
  onLayoutError,
}: GraphFlowCanvasProps) {
  const [stageTheme] = useStageTheme();
  const { fitView } = useReactFlow();
  const { nodes, edges } = canvas;
  const { positions, isLayouting, layoutError, layoutVersion } = useElkLayout(
    snapshotId,
    nodes,
    edges,
  );

  const lastFittedTokenRef = useRef<number>(0);
  const reportedVisibleRef = useRef<number>(0);

  useEffect(() => {
    onLayoutError?.(layoutError);
  }, [layoutError, onLayoutError]);

  // Only fitView when the focal root or filter view resets, NOT when expanding a neighbor.
  useEffect(() => {
    if (nodes.length === 0 || isLayouting || layoutVersion === 0) return;
    if (reportedVisibleRef.current !== fitViewToken) {
      reportedVisibleRef.current = fitViewToken;
      onFirstVisibleGraph?.();
    }
    if (lastFittedTokenRef.current !== fitViewToken) {
      lastFittedTokenRef.current = fitViewToken;
      const frame = window.requestAnimationFrame(() => {
        void fitView({ padding: 0.16, maxZoom: 1.15, duration: 150 });
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [nodes.length, isLayouting, layoutVersion, fitViewToken, fitView, onFirstVisibleGraph]);

  const remainingByNode = useMemo(
    () => computeRemainingExpandable(nodes, edges, direction),
    [nodes, edges, direction],
  );

  // Compute single-focus neighborhood so unrelated nodes/edges recede softly on larger graphs.
  const focusedNodeIds = useMemo<Set<string> | null>(() => {
    if (selectedEdgeId) {
      const activeEdge = edges.find((e) => e.id === selectedEdgeId);
      if (activeEdge) {
        return new Set([activeEdge.source, activeEdge.target]);
      }
    }
    if (selectedNodeId && nodes.length >= 3 && nodes.some((n) => n.id === selectedNodeId)) {
      const set = new Set<string>([selectedNodeId]);
      for (const edge of edges) {
        if (edge.source === selectedNodeId || edge.target === selectedNodeId) {
          set.add(edge.source);
          set.add(edge.target);
        }
      }
      return set;
    }
    return null;
  }, [selectedEdgeId, selectedNodeId, nodes, edges]);

  const flowNodes = useMemo<SymbolFlowNode[]>(() => {
    return nodes.map((symbol) => {
      const remaining = remainingByNode.get(symbol.id) ?? 0;

      return {
        id: symbol.id,
        type: "symbolNode",
        position: positions[symbol.id] ?? { x: 0, y: 0 },
        selected: symbol.id === selectedNodeId,
        data: {
          symbol,
          isRoot: symbol.id === canvas.rootId,
          isSelected: symbol.id === selectedNodeId,
          isDimmed: Boolean(focusedNodeIds && !focusedNodeIds.has(symbol.id)),
          isExpanded: canvas.expandedIds.includes(symbol.id),
          remainingExpandable: remaining,
          expanding: expandingNodeId === symbol.id,
          onExpand: onExpandNode,
          onRefocus: onRefocusNode,
          onInspectObservations: onOpenObservations,
        },
      };
    });
  }, [
    canvas.rootId,
    canvas.expandedIds,
    nodes,
    positions,
    remainingByNode,
    selectedNodeId,
    focusedNodeIds,
    expandingNodeId,
    onExpandNode,
    onRefocusNode,
    onOpenObservations,
  ]);

  const flowEdges = useMemo<SiteFlowEdge[]>(() => {
    const annotated = annotateParallelEdges(edges);
    const activeArrow = stageTheme === "light" ? "#1D4ED8" : "#3B82F6";
    const idleArrow = stageTheme === "light" ? "#848D9E" : "#768096";
    return annotated.map((item) => {
      const isSelected = item.edge.id === selectedEdgeId;
      const isDimmed = Boolean(
        selectedEdgeId
          ? !isSelected
          : focusedNodeIds &&
              !(focusedNodeIds.has(item.edge.source) && focusedNodeIds.has(item.edge.target)),
      );
      return {
        id: item.edge.id,
        source: item.edge.source,
        target: item.edge.target,
        type: "siteEdge",
        selected: isSelected,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 15,
          height: 15,
          color: isSelected ? activeArrow : idleArrow,
        },
        data: {
          site: item.edge,
          isSelfLoop: item.isSelfLoop,
          curveOffset: item.curveOffset,
          parallelTotal: item.parallelTotal,
          isSelected,
          isDimmed,
          onSelectEdge,
        },
      };
    });
  }, [edges, selectedEdgeId, focusedNodeIds, onSelectEdge, stageTheme]);

  const gridDotColor =
    stageTheme === "light" ? "rgba(11, 13, 18, 0.10)" : "rgba(244, 246, 250, 0.09)";

  return (
    <>
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodeClick={(_, node) => onSelectNode(node.data.symbol)}
        onEdgeClick={(_, edge) => {
          if (edge.data) onSelectEdge(edge.data.site);
        }}
        minZoom={0.15}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        className="bg-stage"
      >
        <Background color={gridDotColor} gap={22} size={1} />
        <Controls />
      </ReactFlow>

      {isLayouting && (
        <div className="cm-shadow-control pointer-events-none absolute right-3 top-3 rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-accent">
          ELK 布局计算中...
        </div>
      )}
    </>
  );
}

export default function GraphFlowCanvas(props: GraphFlowCanvasProps) {
  return (
    <ReactFlowProvider>
      <GraphFlowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
