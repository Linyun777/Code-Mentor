import type {
  AnchorKind,
  EvidenceRole,
  EvidenceStatus,
  KnowledgeBindingInput,
  KnowledgeEvidenceRef,
  MappingStatus,
  RecallItem,
  RecallReason,
  RecallResponse,
  ReviewBatchInput,
  ReviewBlock,
  ReviewSelection,
  UnitKind,
} from "../../api/types.ts";
import type { DiffSideTarget, DiffTarget } from "../changes/changesModel.ts";

export const MAX_UNIT_TITLE_CHARS = 120;
export const MAX_CLAIM_TEXT_CHARS = 2000;
export const MAX_CLAIMS_PER_UNIT = 12;
export const MAX_BINDINGS_PER_CLAIM = 8;

export const EVIDENCE_ROLES: EvidenceRole[] = ["direct_impl", "contract", "boundary", "test"];
export const UNIT_KINDS: UnitKind[] = ["flow", "entry", "module"];

export function isRoleAnchorAllowed(role: EvidenceRole, anchorKind: AnchorKind): boolean {
  if (role === "direct_impl" || role === "contract") {
    return anchorKind === "symbol";
  }
  return anchorKind === "symbol" || anchorKind === "site";
}

export function allowedRolesForAnchor(anchorKind: AnchorKind): EvidenceRole[] {
  return EVIDENCE_ROLES.filter((role) => isRoleAnchorAllowed(role, anchorKind));
}

export function unicodeLength(text: string): number {
  return Array.from(text.trim()).length;
}

export function canSelectRecallItem(item: RecallItem, expectedHeadSnapshotId: string | null): boolean {
  if (!expectedHeadSnapshotId) return false;
  if (!item.canReview) return false;
  if (item.evidenceStatus === "insufficient_evidence") return false;
  if (item.mappedBindings.length === 0) return false;
  return item.mappedBindings.every(
    (binding) =>
      binding.target !== null &&
      binding.target.snapshotId === expectedHeadSnapshotId &&
      binding.target.availability === "available",
  );
}

export function buildReviewSelection(item: RecallItem): ReviewSelection {
  const targetEvidenceIds: string[] = [];
  for (const binding of item.mappedBindings) {
    if (!binding.target) {
      throw new Error(`Claim ${item.claimId} has an unmapped binding for role ${binding.role}`);
    }
    targetEvidenceIds.push(binding.target.evidenceId);
  }
  return {
    claimId: item.claimId,
    claimVersionId: item.claimVersionId,
    claimRevision: item.claimRevision,
    expectedReviewId: item.expectedReviewId,
    baselineSnapshotId: item.baselineSnapshotId,
    displayDigest: item.displayDigest,
    targetEvidenceIds,
  };
}

export function buildReviewBatchPayload(args: {
  repoPath: string;
  recall: RecallResponse;
  selectedClaimIds: string[];
  requestId: string;
}): ReviewBatchInput {
  const trimmedPath = args.repoPath.trim();
  if (!trimmedPath.startsWith("/")) {
    throw new Error("本机仓库路径必须为绝对路径（以 / 开头）。");
  }
  const selectedSet = new Set(args.selectedClaimIds);
  const items: ReviewSelection[] = [];
  for (const item of args.recall.items) {
    if (!selectedSet.has(item.claimId)) continue;
    if (!canSelectRecallItem(item, args.recall.targetSnapshotId)) {
      throw new Error(`主张 ${item.claimId} 当前不满足可审阅条件，已阻止提交。`);
    }
    items.push(buildReviewSelection(item));
  }
  if (items.length === 0) {
    throw new Error("请至少勾选一条可审阅主张。");
  }
  return {
    repoPath: trimmedPath,
    targetSnapshotId: args.recall.targetSnapshotId,
    repoGeneration: args.recall.repoGeneration,
    requestId: args.requestId,
    items,
  };
}

export function knowledgeEvidenceRefToDiffSide(
  ref: KnowledgeEvidenceRef,
  title: string,
): DiffSideTarget {
  return {
    snapshotId: ref.snapshotId,
    evidenceId: ref.evidenceId,
    path: ref.path,
    range: ref.range,
    label: `${title} (${ref.path}:${ref.range.startLineNumber})`,
  };
}

export function diffTargetFromRecallReason(reason: RecallReason, claimText: string): DiffTarget {
  const shortClaim = claimText.length > 48 ? `${claimText.slice(0, 48)}…` : claimText;
  const subtitleParts = [
    formatRuleCode(reason.ruleCode),
    formatRoleLabel(reason.role),
    reason.depth !== null ? `D${reason.depth}` : null,
    reason.missingReason ? `原因: ${reason.missingReason}` : null,
  ].filter(Boolean);

  return {
    kind: "evidence",
    title: shortClaim,
    subtitle: subtitleParts.join(" · "),
    old: reason.old ? knowledgeEvidenceRefToDiffSide(reason.old, shortClaim) : null,
    new: reason.new ? knowledgeEvidenceRefToDiffSide(reason.new, shortClaim) : null,
  };
}

export interface ImpactJumpTarget {
  base: string;
  head: string;
  changeId: string;
}

export function impactJumpFromRecallReason(reason: RecallReason): ImpactJumpTarget | null {
  if (!reason.impactAvailable || !reason.changeId) {
    return null;
  }
  return {
    base: reason.base,
    head: reason.head,
    changeId: reason.changeId,
  };
}

export interface DraftBinding extends KnowledgeBindingInput {
  path: string;
  line: number;
  availability: "available" | "blocked";
}

export function prefillDraftBindingsFromRecallItem(item: RecallItem): DraftBinding[] {
  const drafts: DraftBinding[] = [];
  const seen = new Set<string>();
  for (const mapped of item.mappedBindings) {
    if (!mapped.target) continue;
    const dedup = `${mapped.role}:${mapped.target.evidenceId}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    drafts.push({
      role: mapped.role,
      anchorKind: mapped.target.anchorKind,
      anchorId: mapped.target.anchorId,
      evidenceId: mapped.target.evidenceId,
      path: mapped.target.path,
      line: mapped.target.range.startLineNumber,
      availability: mapped.target.availability,
    });
  }
  return drafts;
}

export function formatUnitKindLabel(kind: UnitKind): string {
  switch (kind) {
    case "flow":
      return "业务流程";
    case "entry":
      return "入口";
    case "module":
      return "模块";
  }
}

export function formatRoleLabel(role: EvidenceRole): string {
  switch (role) {
    case "direct_impl":
      return "直接实现";
    case "contract":
      return "契约";
    case "boundary":
      return "边界";
    case "test":
      return "测试源码";
  }
}

export function formatEvidenceStatusLabel(status: EvidenceStatus): string {
  switch (status) {
    case "valid":
      return "证据有效";
    case "potentially_stale":
      return "潜在失效";
    case "insufficient_evidence":
      return "证据不足";
  }
}

export function formatReviewBlockLabel(reason: ReviewBlock | null): string {
  switch (reason) {
    case "not_current":
      return "目标非当前快照（只读）";
    case "claim_changed":
      return "该主张已有更新版本（只读）";
    case "baseline_changed":
      return "所选基准非当前个人基线（只读）";
    case "insufficient_evidence":
      return "证据不足，须补证或修订后才可审阅";
    default:
      return "当前不可勾选审阅";
  }
}

export function formatMappingStatusLabel(status: MappingStatus): string {
  switch (status) {
    case "exact":
      return "原位一致";
    case "aligned":
      return "已映射";
    case "deleted":
      return "已删除";
    case "ambiguous":
      return "歧义";
    case "unmapped":
      return "未映射";
  }
}

export function formatRuleCode(code: string): string {
  switch (code) {
    case "body_changed":
      return "实现变更";
    case "contract_changed":
      return "契约变更";
    case "relations_changed":
      return "关系变更";
    case "edge_added":
      return "新增确定边";
    case "edge_removed":
      return "移除确定边";
    case "site_changed":
      return "调用站点变更";
    case "observation_changed":
      return "解析观察变化";
    case "file_moved":
      return "文件移动/改名";
    case "static_impact":
      return "两跳静态影响";
    case "evidence_blocked":
      return "受限证据 (409)";
    case "anchor_deleted":
      return "目标已删除";
    case "anchor_ambiguous":
      return "匹配歧义";
    case "unknown_dimension":
      return "维度未知";
    case "site_unmapped":
      return "站点未映射";
    case "impact_truncated":
      return "影响搜索截断";
    default:
      return code;
  }
}

export function formatConflictReason(reason: string | undefined): string {
  switch (reason) {
    case "not_current":
      return "目标快照不再是当前快照";
    case "generation_changed":
      return "仓库发布代数已变化";
    case "claim_changed":
      return "所选主张已被编辑或已有新审阅记录";
    case "digest_mismatch":
      return "展示摘要与当前权威预览不一致";
    default:
      return "审阅预览已过期，请重新拉取预览后再确认";
  }
}
