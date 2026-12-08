import "../graph/flow.css";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComparisonSide, ImpactEdge, ImpactNode, ImpactResponse } from "../../api/types";
import { useStageTheme, type StageTheme } from "../../app/theme";
import type { LayoutGuard, LayoutRequest, LayoutResponse, Point } from "../graph/graphModel";
import {
  annotateImpactEdges,
  applyImpactLayoutResult,
  buildImpactElkGraph,
  fallbackImpactGridPositions,
  formatChangeBadge,
  sideLabel,
} from "./changesModel";

interface ImpactNodeData extends Record<string, unknown> {
  node: ImpactNode;
  isRoot: boolean;
  isSelected: boolean;
  isDimmed?: boolean;
}

type ImpactFlowNode = Node<ImpactNodeData, "impactNode">;

interface ImpactEdgeData extends Record<string, unknown> {
  edge: ImpactEdge;
  isSelfLoop: boolean;
  curveOffset: number;
  isSelected: boolean;
  isDimmed?: boolean;
  onSelectEdge: (edge: ImpactEdge) => void;
}

type ImpactFlowEdge = Edge<ImpactEdgeData, "impactEdge">;

export function impactSideColors(
  side: ComparisonSide,
  isSelected: boolean,
  stageTheme: StageTheme = "light",
): {
  stroke: string;
  dash?: string;
  badgeClass: string;
  labelPrefix: string;
} {
  if (side === "old") {
    return {
      stroke: stageTheme === "light" ? (isSelected ? "#B91C1C" : "#DC2626") : (isSelected ? "#FCA5A5" : "#F87171"),
      dash: "6 4",
      badgeClass: "border-danger-border bg-danger-tint text-danger",
      labelPrefix: "旧删",
    };
  }
  if (side === "new") {
    return {
      stroke: stageTheme === "light" ? (isSelected ? "#166534" : "#15803D") : (isSelected ? "#6EE7B7" : "#34D399"),
      badgeClass: "border-ok-border bg-ok-tint text-ok",
      labelPrefix: "新加",
    };
  }
  return {
    stroke: stageTheme === "light" ? (isSelected ? "#1D4ED8" : "#3B82F6") : (isSelected ? "#93D5FF" : "#3B82F6"),
    badgeClass: "border-accent-border bg-accent-tint text-accent",
    labelPrefix: "双侧",
  };
}

function ImpactNodeCard({ data }: NodeProps<ImpactFlowNode>) {
  const { node, isRoot, isSelected, isDimmed = false } = data;
  const primary = node.new ?? node.old;
  const label = primary?.label ?? node.id;
  const path = primary?.path ?? "";
  const line = primary?.range.startLineNumber;

  const borderClass = isSelected
    ? "cm-optical-top border-accent bg-surface cm-shadow-node-active ring-1 ring-accent-border"
    : node.side === "old"
      ? "border-dashed border-danger-border bg-surface hover:border-danger"
      : node.side === "new"
        ? "border-ok-border bg-surface hover:border-ok"
        : isRoot
          ? "cm-optical-top border-accent-border bg-surface cm-shadow-control"
          : "border-hairline-strong bg-surface hover:border-ink/35";

  const sideStyle = impactSideColors(node.side, isSelected);

  return (
    <div
      data-testid="impact-node"
      data-node-id={node.id}
      data-node-label={label}
      data-side={node.side}
      data-depth={node.depth}
      data-direct-caller={node.isDirectCaller ? "true" : "false"}
      className={`w-[272px] rounded-xl border px-3 py-2.5 transition-[opacity,border-color,box-shadow] duration-200 ${
        isDimmed ? "opacity-45 hover:opacity-100" : ""
      } ${borderClass}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className={`!h-2 !w-2 !border-2 !border-surface ${isSelected || isRoot ? "!bg-accent" : "!bg-faint"}`}
      />
      <Handle
        type="source"
        position={Position.Right}
        className={`!h-2 !w-2 !border-2 !border-surface ${isSelected || isRoot ? "!bg-accent" : "!bg-faint"}`}
      />

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {(isRoot || isSelected) && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            )}
            <div
              className={`truncate font-mono text-xs font-semibold ${isSelected ? "text-accent" : "text-ink"}`}
              title={label}
            >
              {label}
            </div>
          </div>
          {primary?.packageId && (
            <div className="truncate font-mono text-[10px] text-faint" title={primary.packageId}>
              {primary.packageId}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-0.5">
          <span className={`rounded border px-1.5 py-0.25 text-[9px] font-medium ${sideStyle.badgeClass}`}>
            {sideLabel(node.side)}
          </span>
          <span className="font-mono text-[9px] cm-tabular text-faint">
            {isRoot ? "根目标" : node.isDirectCaller ? "直接调用者 · D1" : `跳数 D${node.depth}`}
          </span>
        </div>
      </div>

      {path && (
        <div className="mt-1 truncate font-mono text-[10px] cm-tabular text-muted" title={path}>
          {path}
          {line ? `:${line}` : ""}
        </div>
      )}

      {node.changes.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1 border-t border-hairline pt-1.5">
          {node.changes.slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="rounded border border-hairline bg-stage px-1.5 py-0.25 text-[9px] text-muted"
            >
              {formatChangeBadge(tag)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function ImpactEdgeView({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
  data,
}: EdgeProps<ImpactFlowEdge>) {
  const [stageTheme] = useStageTheme();
  if (!data) return null;
  const { edge, isSelfLoop, curveOffset, isSelected, isDimmed = false, onSelectEdge } = data;
  const styleInfo = impactSideColors(edge.side, isSelected, stageTheme);
  const site = edge.newSite ?? edge.oldSite;
  const siteLine = site?.range.startLineNumber ?? 0;
  const siteKind = site?.kind ?? "call";

  let path = "";
  let labelX = 0;
  let labelY = 0;

  if (isSelfLoop) {
    const loopHeight = 56 + curveOffset;
    const spread = 60 + curveOffset * 0.4;
    path = `M ${sourceX} ${sourceY} C ${sourceX + spread} ${sourceY - loopHeight}, ${targetX - spread} ${targetY - loopHeight}, ${targetX} ${targetY}`;
    labelX = (sourceX + targetX) / 2;
    labelY = Math.min(sourceY, targetY) - loopHeight * 0.78;
  } else {
    const dx = targetX - sourceX;
    const dy = targetY - sourceY;
    const len = Math.hypot(dx, dy) || 1;
    const nx = dx > 0 || (dx === 0 && dy >= 0) ? -dy / len : dy / len;
    const ny = dx > 0 || (dx === 0 && dy >= 0) ? dx / len : -dx / len;
    const cx = (sourceX + targetX) / 2 + nx * curveOffset;
    const cy = (sourceY + targetY) / 2 + ny * curveOffset;
    path = `M ${sourceX} ${sourceY} Q ${cx} ${cy} ${targetX} ${targetY}`;
    labelX = 0.25 * sourceX + 0.5 * cx + 0.25 * targetX;
    labelY = 0.25 * sourceY + 0.5 * cy + 0.25 * targetY;
  }

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        interactionWidth={18}
        style={{
          stroke: styleInfo.stroke,
          strokeOpacity: isSelected ? 1 : isDimmed ? 0.30 : 0.85,
          strokeWidth: isSelected ? 2.4 : 1.6,
          strokeDasharray: styleInfo.dash,
          transition: "stroke-opacity 180ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      />
      <EdgeLabelRenderer>
        <div
          style={{
            position: "absolute",
            transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
            pointerEvents: "none",
            background: "var(--scrim-label)",
            padding: "5px 9px",
          }}
        >
          <button
            type="button"
            data-testid="impact-edge-label"
            data-edge-id={edge.id}
            data-side={edge.side}
            data-site-status={edge.siteStatus}
            data-site-line={siteLine}
            onClick={(e) => {
              e.stopPropagation();
              onSelectEdge(edge);
            }}
            style={{ pointerEvents: "all" }}
            className={`nodrag nopan cm-pressable rounded-md border px-1.5 py-0.5 font-mono text-[10px] cm-tabular leading-none ${
              isSelected
                ? "border-accent bg-accent text-white cm-shadow-control"
                : `${isDimmed ? "opacity-45 hover:opacity-100" : ""} ${styleInfo.badgeClass} bg-surface hover:border-ink/40`
            }`}
            title={`${styleInfo.labelPrefix} · ${siteKind} @ ${site?.path ?? ""}:${siteLine}`}
          >
            {styleInfo.labelPrefix} {siteKind} L{siteLine}
          </button>
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes: NodeTypes = { impactNode: ImpactNodeCard };
const edgeTypes: EdgeTypes = { impactEdge: ImpactEdgeView };

function useImpactElkLayout(
  graphKey: string,
  nodes: ImpactNode[],
  edges: ImpactEdge[],
): {
  positions: Record<string, Point>;
  isLayouting: boolean;
  layoutError: string | null;
  layoutVersion: number;
} {
  const workerRef = useRef<Worker | null>(null);
  const guardRef = useRef<LayoutGuard>({ seq: 0, snapshotId: "" });
  const positionsRef = useRef<Record<string, Point>>({});
  const nodesRef = useRef<ImpactNode[]>(nodes);
  nodesRef.current = nodes;

  const [state, setState] = useState({
    positions: {} as Record<string, Point>,
    isLayouting: false,
    layoutError: null as string | null,
    layoutVersion: 0,
  });

  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!graphKey || nodes.length === 0) {
      guardRef.current = { seq: guardRef.current.seq + 1, snapshotId: graphKey };
      positionsRef.current = {};
      setState((prev) => ({
        positions: {},
        isLayouting: false,
        layoutError: null,
        layoutVersion: prev.layoutVersion + 1,
      }));
      return;
    }

    const nextSeq = guardRef.current.seq + 1;
    if (guardRef.current.snapshotId !== graphKey) {
      positionsRef.current = {};
    }
    guardRef.current = { seq: nextSeq, snapshotId: graphKey };

    let worker = workerRef.current;
    if (!worker) {
      worker = new Worker(new URL("../graph/layout.worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = (event: MessageEvent<LayoutResponse>) => {
        const outcome = applyImpactLayoutResult(
          guardRef.current,
          event.data,
          nodesRef.current,
          positionsRef.current,
        );
        if (!outcome.applied) return;
        positionsRef.current = outcome.positions;
        setState((prev) => ({
          positions: outcome.positions,
          isLayouting: false,
          layoutError: outcome.error,
          layoutVersion: prev.layoutVersion + 1,
        }));
      };
      worker.onerror = (event) => {
        const fallback = fallbackImpactGridPositions(nodesRef.current, positionsRef.current);
        positionsRef.current = fallback;
        setState((prev) => ({
          positions: fallback,
          isLayouting: false,
          layoutError: event.message || "Layout worker failed",
          layoutVersion: prev.layoutVersion + 1,
        }));
      };
      workerRef.current = worker;
    }

    const interim = fallbackImpactGridPositions(nodes, positionsRef.current);
    positionsRef.current = interim;
    setState((prev) => ({
      ...prev,
      positions: interim,
      isLayouting: true,
      layoutError: null,
    }));

    const payload: LayoutRequest = {
      seq: nextSeq,
      snapshotId: graphKey,
      graph: buildImpactElkGraph(nodes, edges),
    };
    worker.postMessage(payload);
  }, [graphKey, nodes, edges]);

  return state;
}

export interface ImpactFlowCanvasProps {
  graphKey: string;
  impact: ImpactResponse;
  nodeLabelMap: Map<string, string>;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  onSelectNode: (node: ImpactNode) => void;
  onSelectEdge: (edge: ImpactEdge, sourceLabel: string, targetLabel: string) => void;
  onLayoutError?: (error: string | null) => void;
}

function ImpactFlowCanvasInner({
  graphKey,
  impact,
  nodeLabelMap,
  selectedNodeId,
  selectedEdgeId,
  onSelectNode,
  onSelectEdge,
  onLayoutError,
}: ImpactFlowCanvasProps) {
  const [stageTheme] = useStageTheme();
  const { fitView } = useReactFlow();
  const { nodes, edges } = impact;
  const rootSet = useMemo(() => new Set(impact.roots), [impact.roots]);
  const { positions, isLayouting, layoutError, layoutVersion } = useImpactElkLayout(
    graphKey,
    nodes,
    edges,
  );

  useEffect(() => {
    onLayoutError?.(layoutError);
  }, [layoutError, onLayoutError]);

  const lastFittedKeyRef = useRef<string>("");
  useEffect(() => {
    if (nodes.length === 0 || isLayouting || layoutVersion === 0) return;
    const fitKey = `${graphKey}:${layoutVersion}`;
    if (lastFittedKeyRef.current === fitKey) return;
    lastFittedKeyRef.current = fitKey;
    const frame = window.requestAnimationFrame(() => {
      void fitView({ padding: 0.18, maxZoom: 1.15, duration: 150 });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [nodes.length, isLayouting, graphKey, layoutVersion, fitView]);

  const focusedNodeIds = useMemo<Set<string> | null>(() => {
    if (selectedEdgeId) {
      const activeEdge = edges.find((e) => e.id === selectedEdgeId);
      if (activeEdge) return new Set([activeEdge.source, activeEdge.target]);
    }
    if (selectedNodeId && nodes.length >= 3) {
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
  }, [selectedEdgeId, selectedNodeId, nodes.length, edges]);

  const flowNodes = useMemo<ImpactFlowNode[]>(() => {
    return nodes.map((node) => ({
      id: node.id,
      type: "impactNode",
      position: positions[node.id] ?? { x: 0, y: 0 },
      selected: node.id === selectedNodeId,
      data: {
        node,
        isRoot: rootSet.has(node.id),
        isSelected: node.id === selectedNodeId,
        isDimmed: Boolean(focusedNodeIds && !focusedNodeIds.has(node.id)),
      },
    }));
  }, [nodes, positions, rootSet, selectedNodeId, focusedNodeIds]);

  const flowEdges = useMemo<ImpactFlowEdge[]>(() => {
    const annotated = annotateImpactEdges(edges);
    return annotated.map((item) => {
      const isSelected = item.edge.id === selectedEdgeId;
      const isDimmed = Boolean(
        selectedEdgeId
          ? !isSelected
          : focusedNodeIds &&
              !(focusedNodeIds.has(item.edge.source) && focusedNodeIds.has(item.edge.target)),
      );
      const styleInfo = impactSideColors(
        item.edge.side,
        isSelected,
        stageTheme,
      );
      return {
        id: item.edge.id,
        source: item.edge.source,
        target: item.edge.target,
        type: "impactEdge",
        selected: isSelected,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 15,
          height: 15,
          color: styleInfo.stroke,
        },
        data: {
          edge: item.edge,
          isSelfLoop: item.isSelfLoop,
          curveOffset: item.curveOffset,
          isSelected,
          isDimmed,
          onSelectEdge: (edge) =>
            onSelectEdge(
              edge,
              nodeLabelMap.get(edge.source) ?? edge.source,
              nodeLabelMap.get(edge.target) ?? edge.target,
            ),
        },
      };
    });
  }, [edges, selectedEdgeId, focusedNodeIds, nodeLabelMap, onSelectEdge, stageTheme]);

  const gridDotColor =
    stageTheme === "light" ? "rgba(11, 13, 18, 0.11)" : "rgba(244, 246, 250, 0.10)";

  return (
    <>
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodeClick={(_, node) => onSelectNode(node.data.node)}
        onEdgeClick={(_, edge) => {
          if (!edge.data) return;
          const e = edge.data.edge;
          onSelectEdge(
            e,
            nodeLabelMap.get(e.source) ?? e.source,
            nodeLabelMap.get(e.target) ?? e.target,
          );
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

export default function ImpactFlowCanvas(props: ImpactFlowCanvasProps) {
  return (
    <ReactFlowProvider>
      <ImpactFlowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
