import type {
  ComparisonSide,
  ComparisonSummaryData,
  EdgeChangeRow,
  EdgeKind,
  FileChangeRow,
  HistoryItem,
  ImpactEdge,
  ImpactNode,
  ObservationChangeRow,
  SiteChangeRow,
  SiteRef,
  SourceRange,
  SymbolChange,
  SymbolChangeRow,
  SymbolRef,
} from "../../api/types.ts";
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  type ElkGraphInput,
  type LayoutGuard,
  type LayoutResponse,
  type Point,
} from "../graph/graphModel.ts";

export interface DiffSideTarget {
  snapshotId: string;
  evidenceId: string | null;
  path: string;
  range: SourceRange;
  highlightRange?: SourceRange | null;
  label: string;
}

export type DiffTarget =
  | { kind: "none" }
  | { kind: "file"; row: FileChangeRow; title: string }
  | {
      kind: "evidence";
      title: string;
      subtitle: string | null;
      old: DiffSideTarget | null;
      new: DiffSideTarget | null;
    };

export type SideFetchStatus = "missing" | "loading" | "readable" | "unavailable" | "error";

export type DiffRenderMode =
  | "empty"
  | "file_card"
  | "loading"
  | "dual_diff"
  | "split_fallback";

export interface AnnotatedImpactEdge {
  edge: ImpactEdge;
  isSelfLoop: boolean;
  parallelIndex: number;
  parallelTotal: number;
  curveOffset: number;
}

const IMPACTABLE_EDGE_KINDS = new Set<EdgeKind>(["call", "construct", "render"]);
const TS_INDEXED_EXT = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;

export function isIndexedFilePath(path: string): boolean {
  return TS_INDEXED_EXT.test(path);
}

export function resolveDefaultComparisonPair(
  history: HistoryItem[],
): { base: string; head: string } | null {
  if (history.length < 2) return null;
  const head = history.find((item) => item.current) ?? history[0];
  const prior = history.find(
    (item) => item.snapshotId !== head.snapshotId && item.seq < head.seq,
  );
  const fallback = history.find((item) => item.snapshotId !== head.snapshotId);
  const base = prior ?? fallback;
  if (!base) return null;
  return { base: base.snapshotId, head: head.snapshotId };
}

export function hasZeroIndexedChanges(summary: ComparisonSummaryData): boolean {
  return (
    summary.symbols.total === 0 &&
    summary.edges.total === 0 &&
    summary.sites.total === 0 &&
    summary.observations.total === 0 &&
    summary.unknown === 0 &&
    summary.ambiguous === 0
  );
}

export function isImpactableSymbol(row: SymbolChangeRow): boolean {
  if (row.matchStatus === "ambiguous" || row.matchStatus === "unknown") {
    return false;
  }
  return row.changes.some((change) => change !== "unknown" && change !== "unchanged");
}

export function isImpactableEdge(row: EdgeChangeRow): boolean {
  if (row.change === "unchanged" || row.change === "uncertain") {
    return false;
  }
  return IMPACTABLE_EDGE_KINDS.has(row.kind);
}

export function nonImpactableSymbolReason(row: SymbolChangeRow): string {
  if (row.matchStatus === "ambiguous") {
    return "该符号存在多个候选（ambiguous），系统拒绝建立不确定映射，因此不展开反向影响；可在左侧展开双方候选核对证据。";
  }
  if (row.matchStatus === "unknown") {
    return `该符号匹配或变化维度未知（${row.reason ?? "unknown"}），仅可查看确定声明变化的影响。`;
  }
  return "仅已确定发生变化的符号支持反向调用影响追踪。";
}

export function nonImpactableEdgeReason(row: EdgeChangeRow): string {
  if (row.change === "uncertain") {
    return `该边变化不确定（${row.reason ?? "uncertain"}），请展开站点或观察列表查看具体原因。`;
  }
  if (!IMPACTABLE_EDGE_KINDS.has(row.kind)) {
    return `边类型 ${row.kind} 不参与反向调用影响追踪（仅支持 call / construct / render）。`;
  }
  return "未发生变化的边不展开反向影响。";
}

export function symbolRefToDiffSide(ref: SymbolRef): DiffSideTarget {
  return {
    snapshotId: ref.snapshotId,
    evidenceId: ref.evidenceId,
    path: ref.path,
    range: ref.range,
    label: `${ref.label} (${ref.path}:${ref.range.startLineNumber})`,
  };
}

export function siteRefToDiffSide(ref: SiteRef, title?: string): DiffSideTarget {
  return {
    snapshotId: ref.snapshotId,
    evidenceId: ref.evidenceId,
    path: ref.path,
    range: ref.range,
    label: title ? `${title} (${ref.path}:${ref.range.startLineNumber})` : `${ref.kind} @ ${ref.path}:${ref.range.startLineNumber}`,
  };
}

export function diffTargetFromFile(row: FileChangeRow): DiffTarget {
  const path = row.new?.path ?? row.old?.path ?? row.changeId;
  return {
    kind: "file",
    row,
    title: path,
  };
}

export function diffTargetFromSymbol(row: SymbolChangeRow): DiffTarget {
  const label = row.new?.label ?? row.old?.label ?? row.changeId;
  return {
    kind: "evidence",
    title: label,
    subtitle: row.changes.join(", "),
    old: row.old ? symbolRefToDiffSide(row.old) : null,
    new: row.new ? symbolRefToDiffSide(row.new) : null,
  };
}

export function diffTargetFromCandidate(
  candidate: SymbolRef,
  baseSnapshotId: string,
): DiffTarget {
  const isOldSide = candidate.snapshotId === baseSnapshotId;
  return {
    kind: "evidence",
    title: `${candidate.label}（候选）`,
    subtitle: isOldSide ? "旧侧候选声明" : "新侧候选声明",
    old: isOldSide ? symbolRefToDiffSide(candidate) : null,
    new: isOldSide ? null : symbolRefToDiffSide(candidate),
  };
}

export function diffTargetFromEdge(row: EdgeChangeRow): DiffTarget {
  const endpoints = row.new ?? row.old;
  const title = endpoints
    ? `${endpoints.source.label} → ${endpoints.target.label}`
    : `${row.kind} (${row.change})`;
  return {
    kind: "evidence",
    title,
    subtitle: `${row.kind} · ${row.change}`,
    old: row.preview.oldSite ? siteRefToDiffSide(row.preview.oldSite, title) : null,
    new: row.preview.newSite ? siteRefToDiffSide(row.preview.newSite, title) : null,
  };
}

export function diffTargetFromSite(site: SiteChangeRow, title: string): DiffTarget {
  return {
    kind: "evidence",
    title,
    subtitle: `站点 · ${site.siteStatus}`,
    old: site.oldSite ? siteRefToDiffSide(site.oldSite, title) : null,
    new: site.newSite ? siteRefToDiffSide(site.newSite, title) : null,
  };
}

export function diffTargetFromObservation(row: ObservationChangeRow): DiffTarget {
  const site = row.new?.site ?? row.old?.site;
  const title = site ? `${site.kind} @ ${site.path}:${site.range.startLineNumber}` : row.changeId;
  return {
    kind: "evidence",
    title,
    subtitle: `观察 · ${row.change}`,
    old: row.old ? siteRefToDiffSide(row.old.site, title) : null,
    new: row.new ? siteRefToDiffSide(row.new.site, title) : null,
  };
}

export function diffTargetFromImpactNode(node: ImpactNode): DiffTarget {
  const label = node.new?.label ?? node.old?.label ?? node.id;
  return {
    kind: "evidence",
    title: label,
    subtitle: node.changes.length > 0 ? node.changes.join(", ") : `影响节点 (${node.side})`,
    old: node.old ? symbolRefToDiffSide(node.old) : null,
    new: node.new ? symbolRefToDiffSide(node.new) : null,
  };
}

export function diffTargetFromImpactEdge(edge: ImpactEdge, sourceLabel: string, targetLabel: string): DiffTarget {
  const title = `${sourceLabel} → ${targetLabel}`;
  return {
    kind: "evidence",
    title,
    subtitle: `反向影响边 · ${edge.side} · ${edge.siteStatus}`,
    old: edge.oldSite ? siteRefToDiffSide(edge.oldSite, title) : null,
    new: edge.newSite ? siteRefToDiffSide(edge.newSite, title) : null,
  };
}

/**
 * Resolves the strict 3-state rendering mode required by stage-2 §3.5:
 * - Non-indexed/file rows -> "file_card" (zero /evidence requests)
 * - Both sides readable -> "dual_diff" (offline Monaco DiffEditor)
 * - Either side null or 409/error -> "split_fallback" (NEVER empty-string diff)
 */
export function resolveDiffRenderMode(
  target: DiffTarget,
  oldStatus: SideFetchStatus,
  newStatus: SideFetchStatus,
): DiffRenderMode {
  if (target.kind === "none") return "empty";
  if (target.kind === "file") return "file_card";
  if (!target.old && !target.new) return "empty";

  if (oldStatus === "readable" && newStatus === "readable") {
    return "dual_diff";
  }

  // Wait for dual-diff only when both sides exist and neither has failed/been restricted.
  if (
    target.old !== null &&
    target.new !== null &&
    (oldStatus === "loading" || newStatus === "loading") &&
    oldStatus !== "unavailable" &&
    newStatus !== "unavailable" &&
    oldStatus !== "error" &&
    newStatus !== "error"
  ) {
    return "loading";
  }

  return "split_fallback";
}

export function annotateImpactEdges(edges: ImpactEdge[]): AnnotatedImpactEdge[] {
  const groups = new Map<string, ImpactEdge[]>();
  const selfLoops = new Map<string, ImpactEdge[]>();

  for (const edge of edges) {
    if (edge.source === edge.target) {
      const bucket = selfLoops.get(edge.source) ?? [];
      bucket.push(edge);
      selfLoops.set(edge.source, bucket);
      continue;
    }
    const pairKey =
      edge.source < edge.target ? `${edge.source}::${edge.target}` : `${edge.target}::${edge.source}`;
    const bucket = groups.get(pairKey) ?? [];
    bucket.push(edge);
    groups.set(pairKey, bucket);
  }

  const result = new Map<string, AnnotatedImpactEdge>();

  for (const bucket of selfLoops.values()) {
    const ordered = [...bucket].sort((a, b) => edgeSortLine(a) - edgeSortLine(b) || a.id.localeCompare(b.id));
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
        edgeSortLine(a) - edgeSortLine(b) ||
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

function edgeSortLine(edge: ImpactEdge): number {
  return edge.newSite?.range.startLineNumber ?? edge.oldSite?.range.startLineNumber ?? 0;
}

export function buildImpactElkGraph(nodes: ImpactNode[], edges: ImpactEdge[]): ElkGraphInput {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const seenPairs = new Set<string>();
  const elkEdges: Array<{ id: string; sources: [string]; targets: [string] }> = [];

  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    const key = `${edge.source}->${edge.target}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    elkEdges.push({
      id: `impact-elk:${seenPairs.size}`,
      sources: [edge.source],
      targets: [edge.target],
    });
  }

  return {
    id: "codementor-impact-root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.layered.cycleBreaking.strategy": "GREEDY",
      "elk.spacing.nodeNode": "44",
      "elk.layered.spacing.nodeNodeBetweenLayers": "124",
      "elk.spacing.edgeNode": "28",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
    },
    children: nodes.map((node) => ({
      id: node.id,
      width: NODE_WIDTH,
      height: NODE_HEIGHT + 8,
    })),
    edges: elkEdges,
  };
}

export function fallbackImpactGridPositions(
  nodes: ImpactNode[],
  existing: Record<string, Point>,
): Record<string, Point> {
  const next: Record<string, Point> = {};
  nodes.forEach((node, idx) => {
    if (existing[node.id]) {
      next[node.id] = existing[node.id];
    } else {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      next[node.id] = { x: col * (NODE_WIDTH + 60), y: row * (NODE_HEIGHT + 60) };
    }
  });
  return next;
}

export function applyImpactLayoutResult(
  guard: LayoutGuard,
  response: LayoutResponse,
  nodes: ImpactNode[],
  existing: Record<string, Point>,
): { applied: boolean; positions: Record<string, Point>; error: string | null } {
  if (response.seq !== guard.seq || response.snapshotId !== guard.snapshotId) {
    return { applied: false, positions: existing, error: null };
  }
  if (response.error) {
    return {
      applied: true,
      positions: fallbackImpactGridPositions(nodes, existing),
      error: response.error,
    };
  }
  const merged = fallbackImpactGridPositions(nodes, existing);
  for (const node of nodes) {
    const point = response.positions[node.id];
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      merged[node.id] = point;
    }
  }
  return { applied: true, positions: merged, error: null };
}

export function sideLabel(side: ComparisonSide): string {
  if (side === "old") return "旧侧删除";
  if (side === "new") return "新侧新增";
  return "两侧保留";
}

export function formatChangeBadge(change: SymbolChange | string): string {
  switch (change) {
    case "added":
      return "新增";
    case "deleted":
      return "删除";
    case "removed":
      return "移除";
    case "modified":
      return "修改";
    case "moved":
      return "移动";
    case "renamed":
      return "重命名";
    case "contract_changed":
      return "契约变更";
    case "body_changed":
      return "实现变更";
    case "relations_changed":
      return "关系变更";
    case "resolution_only":
      return "解析变化";
    case "site_changed":
      return "站点变更";
    case "changed":
      return "变化";
    case "ambiguous":
      return "歧义";
    case "uncertain":
      return "待判";
    case "unknown":
      return "未知";
    case "unchanged":
      return "无变化";
    default:
      return change;
  }
}
