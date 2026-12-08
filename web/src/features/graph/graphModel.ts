import type {
  GraphDirection,
  GraphEdge,
  GraphNode,
  GraphResponse,
  TruncationReason,
} from "../../api/types.ts";

export const MAX_CANVAS_NODES = 200;
export const MAX_CANVAS_EDGES = 500;
export const NODE_WIDTH = 272;
export const NODE_HEIGHT = 92;

export interface Point {
  x: number;
  y: number;
}

export interface CanvasGraphState {
  snapshotId: string;
  rootId: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  expandedIds: string[];
  serverTruncationReasons: TruncationReason[];
  localTruncationReasons: ("node_limit" | "edge_limit")[];
}

export interface AnnotatedEdge {
  edge: GraphEdge;
  isSelfLoop: boolean;
  parallelIndex: number;
  parallelTotal: number;
  curveOffset: number;
}

export interface ElkGraphInput {
  id: string;
  layoutOptions: Record<string, string>;
  children: Array<{ id: string; width: number; height: number }>;
  edges: Array<{ id: string; sources: [string]; targets: [string] }>;
}

export interface LayoutRequest {
  seq: number;
  snapshotId: string;
  graph: ElkGraphInput;
}

export interface LayoutResponse {
  seq: number;
  snapshotId: string;
  positions: Record<string, Point>;
  error?: string;
}

export interface LayoutGuard {
  seq: number;
  snapshotId: string;
}

export function createCanvasFromGraph(response: GraphResponse, rootId: string): CanvasGraphState {
  const seenNodes = new Set<string>();
  const nodes: GraphNode[] = [];
  for (const node of response.nodes) {
    if (!seenNodes.has(node.id) && nodes.length < MAX_CANVAS_NODES) {
      seenNodes.add(node.id);
      nodes.push(node);
    }
  }
  const seenEdges = new Set<string>();
  const edges: GraphEdge[] = [];
  for (const edge of response.edges) {
    if (
      !seenEdges.has(edge.id) &&
      seenNodes.has(edge.source) &&
      seenNodes.has(edge.target) &&
      edges.length < MAX_CANVAS_EDGES
    ) {
      seenEdges.add(edge.id);
      edges.push(edge);
    }
  }
  return {
    snapshotId: response.snapshotId,
    rootId,
    nodes,
    edges,
    expandedIds: [rootId],
    serverTruncationReasons: [...response.truncationReasons],
    localTruncationReasons: [],
  };
}

export function mergeExpansion(
  current: CanvasGraphState,
  expansion: GraphResponse,
  expandedNodeId: string,
): CanvasGraphState {
  if (expansion.snapshotId !== current.snapshotId) {
    return current;
  }

  const nodeMap = new Map<string, GraphNode>();
  const nodes: GraphNode[] = [];
  for (const existing of current.nodes) {
    nodeMap.set(existing.id, existing);
    nodes.push(existing);
  }

  const localReasons = new Set<"node_limit" | "edge_limit">(current.localTruncationReasons);

  for (const incoming of expansion.nodes) {
    if (nodeMap.has(incoming.id)) continue;
    if (nodes.length >= MAX_CANVAS_NODES) {
      localReasons.add("node_limit");
      continue;
    }
    nodeMap.set(incoming.id, incoming);
    nodes.push(incoming);
  }

  const edgeIds = new Set(current.edges.map((e) => e.id));
  const edges = [...current.edges];

  for (const incoming of expansion.edges) {
    if (edgeIds.has(incoming.id)) continue;
    if (!nodeMap.has(incoming.source) || !nodeMap.has(incoming.target)) {
      continue;
    }
    if (edges.length >= MAX_CANVAS_EDGES) {
      localReasons.add("edge_limit");
      continue;
    }
    edgeIds.add(incoming.id);
    edges.push(incoming);
  }

  const serverReasons = new Set<TruncationReason>(current.serverTruncationReasons);
  for (const reason of expansion.truncationReasons) {
    serverReasons.add(reason);
  }

  const expandedIds = current.expandedIds.includes(expandedNodeId)
    ? current.expandedIds
    : [...current.expandedIds, expandedNodeId];

  return {
    ...current,
    nodes,
    edges,
    expandedIds,
    serverTruncationReasons: [...serverReasons].sort(),
    localTruncationReasons: [...localReasons].sort(),
  };
}

export function computeRemainingExpandable(
  nodes: GraphNode[],
  edges: GraphEdge[],
  direction: GraphDirection,
): Map<string, number> {
  const loadedIn = new Map<string, number>();
  const loadedOut = new Map<string, number>();
  for (const edge of edges) {
    loadedIn.set(edge.target, (loadedIn.get(edge.target) ?? 0) + 1);
    loadedOut.set(edge.source, (loadedOut.get(edge.source) ?? 0) + 1);
  }
  const remaining = new Map<string, number>();
  for (const symbol of nodes) {
    const incoming = loadedIn.get(symbol.id) ?? 0;
    const outgoing = loadedOut.get(symbol.id) ?? 0;
    if (direction === "in") {
      remaining.set(symbol.id, Math.max(0, symbol.inDegree - incoming));
    } else if (direction === "out") {
      remaining.set(symbol.id, Math.max(0, symbol.outDegree - outgoing));
    } else {
      remaining.set(
        symbol.id,
        Math.max(0, symbol.inDegree - incoming) + Math.max(0, symbol.outDegree - outgoing),
      );
    }
  }
  return remaining;
}

export function annotateParallelEdges(edges: GraphEdge[]): AnnotatedEdge[] {
  const groups = new Map<string, GraphEdge[]>();
  const selfLoops = new Map<string, GraphEdge[]>();

  for (const edge of edges) {
    if (edge.source === edge.target) {
      const bucket = selfLoops.get(edge.source) ?? [];
      bucket.push(edge);
      selfLoops.set(edge.source, bucket);
      continue;
    }
    // Group unordered node pairs so bidirectional 2-cycles (A->B and B->A) also separate cleanly.
    const pairKey =
      edge.source < edge.target ? `${edge.source}::${edge.target}` : `${edge.target}::${edge.source}`;
    const bucket = groups.get(pairKey) ?? [];
    bucket.push(edge);
    groups.set(pairKey, bucket);
  }

  const result = new Map<string, AnnotatedEdge>();

  for (const bucket of selfLoops.values()) {
    const ordered = [...bucket].sort(
      (a, b) => a.siteLine - b.siteLine || a.id.localeCompare(b.id),
    );
    ordered.forEach((edge, index) => {
      result.set(edge.id, {
        edge,
        isSelfLoop: true,
        parallelIndex: index,
        parallelTotal: ordered.length,
        curveOffset: 38 + index * 20,
      });
    });
  }

  for (const bucket of groups.values()) {
    const ordered = [...bucket].sort(
      (a, b) =>
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target) ||
        a.sitePath.localeCompare(b.sitePath) ||
        a.siteLine - b.siteLine ||
        a.id.localeCompare(b.id),
    );
    const total = ordered.length;
    ordered.forEach((edge, index) => {
      const centered = index - (total - 1) / 2;
      result.set(edge.id, {
        edge,
        isSelfLoop: false,
        parallelIndex: index,
        parallelTotal: total,
        curveOffset: centered * 32,
      });
    });
  }

  return edges.map((edge) => result.get(edge.id)!);
}

export function buildElkGraph(nodes: GraphNode[], edges: GraphEdge[]): ElkGraphInput {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const seenPairs = new Set<string>();
  const elkEdges: Array<{ id: string; sources: [string]; targets: [string] }> = [];

  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    const key = `${edge.source}->${edge.target}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    elkEdges.push({
      id: `elk:${seenPairs.size}`,
      sources: [edge.source],
      targets: [edge.target],
    });
  }

  return {
    id: "codementor-focus-root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.layered.cycleBreaking.strategy": "GREEDY",
      "elk.spacing.nodeNode": "44",
      "elk.layered.spacing.nodeNodeBetweenLayers": "120",
      "elk.spacing.edgeNode": "28",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
    },
    children: nodes.map((node) => ({
      id: node.id,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    })),
    edges: elkEdges,
  };
}

export function fallbackGridPositions(
  nodes: GraphNode[],
  existing: Record<string, Point>,
): Record<string, Point> {
  const next: Record<string, Point> = {};
  nodes.forEach((node, idx) => {
    if (existing[node.id]) {
      next[node.id] = existing[node.id];
    } else {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      next[node.id] = { x: col * (NODE_WIDTH + 60), y: row * (NODE_HEIGHT + 52) };
    }
  });
  return next;
}

export function applyLayoutResult(
  guard: LayoutGuard,
  response: LayoutResponse,
  nodes: GraphNode[],
  existing: Record<string, Point>,
): { applied: boolean; positions: Record<string, Point>; error: string | null } {
  if (response.seq !== guard.seq || response.snapshotId !== guard.snapshotId) {
    return { applied: false, positions: existing, error: null };
  }
  if (response.error) {
    return {
      applied: true,
      positions: fallbackGridPositions(nodes, existing),
      error: response.error,
    };
  }
  const merged = fallbackGridPositions(nodes, existing);
  for (const node of nodes) {
    const point = response.positions[node.id];
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      merged[node.id] = point;
    }
  }
  return { applied: true, positions: merged, error: null };
}
