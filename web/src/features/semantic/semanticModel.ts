import type {
  RecallItem,
  SemanticCitation,
  SemanticCitedEvidence,
  SemanticFallbackReason,
  SemanticLimitationCode,
  SemanticLocalReason,
  SemanticOverrideCode,
  SemanticPriority,
  SemanticRunStatus,
  SourceRange,
} from "../../api/types.ts";
import type { DiffSideTarget, DiffTarget } from "../changes/changesModel.ts";
import type { ImpactJumpTarget } from "../knowledge/knowledgeModel.ts";

export type RecallSortMode = "default" | "recommended";

export function isTerminalSemanticStatus(status: SemanticRunStatus): boolean {
  return status !== "running";
}

/**
 * Validates UTF-16 offset + 1-based Monaco line/column coordinates against text
 * (JS strings are UTF-16 code-unit indexed natively, matching Monaco and Core SourceRanges).
 */
export function isValidRangeForText(range: SourceRange, text: string): boolean {
  if (
    range.startOffset < 0 ||
    range.endOffset <= range.startOffset ||
    range.endOffset > text.length ||
    range.startLineNumber < 1 ||
    range.endLineNumber < range.startLineNumber ||
    range.startColumn < 1 ||
    range.endColumn < 1
  ) {
    return false;
  }

  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      // \r\n or \r
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i += 1;
      }
      lineStarts.push(i + 1);
    } else if (ch === 10) {
      lineStarts.push(i + 1);
    }
  }

  const positionOf = (offset: number): [number, number] => {
    let lo = 0;
    let hi = lineStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lineStarts[mid] <= offset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const line = lo; // 1-based
    const col = offset - lineStarts[line - 1] + 1; // 1-based
    return [line, col];
  };

  const [sLine, sCol] = positionOf(range.startOffset);
  const [eLine, eCol] = positionOf(range.endOffset);
  return (
    sLine === range.startLineNumber &&
    sCol === range.startColumn &&
    eLine === range.endLineNumber &&
    eCol === range.endColumn
  );
}

/**
 * Per stage-3b §3.5:
 * Prefer `excerptRange` ONLY when it is non-null, strictly within `evidenceRange`,
 * and its UTF-16 offsets match line/column positions in `text`; otherwise fall back to `evidenceRange`.
 */
export function resolveHighlightRange(
  evidenceRange: SourceRange,
  excerptRange: SourceRange | null | undefined,
  text: string,
): { range: SourceRange; isExcerpt: boolean } {
  if (!excerptRange) {
    return { range: evidenceRange, isExcerpt: false };
  }
  const withinBounds =
    excerptRange.startOffset >= evidenceRange.startOffset &&
    excerptRange.endOffset <= evidenceRange.endOffset &&
    excerptRange.startOffset < excerptRange.endOffset;
  if (!withinBounds) {
    return { range: evidenceRange, isExcerpt: false };
  }
  if (!isValidRangeForText(excerptRange, text)) {
    return { range: evidenceRange, isExcerpt: false };
  }
  return { range: excerptRange, isExcerpt: true };
}

function citedToDiffSide(cited: SemanticCitedEvidence, label: string): DiffSideTarget {
  const effectiveRange = cited.excerptRange ?? cited.range;
  return {
    snapshotId: cited.snapshotId,
    evidenceId: cited.evidenceId,
    path: cited.path,
    range: effectiveRange,
    highlightRange: cited.excerptRange,
    label: `${label} (${cited.path}:${effectiveRange.startLineNumber})`,
  };
}

export function diffTargetFromSemanticCitation(citation: SemanticCitation): DiffTarget {
  return {
    kind: "evidence",
    title: citation.factText,
    subtitle: `${citation.factId} · ${citation.base === citation.head ? "单快照证据" : "语义引用"}`,
    old: citation.old ? citedToDiffSide(citation.old, citation.factId) : null,
    new: citation.new ? citedToDiffSide(citation.new, citation.factId) : null,
  };
}

export function impactJumpFromSemanticCitation(citation: SemanticCitation): ImpactJumpTarget | null {
  if (!citation.impactAvailable || !citation.changeId) {
    return null;
  }
  return {
    base: citation.base,
    head: citation.head,
    changeId: citation.changeId,
  };
}

/**
 * Per stage-3b §3.3:
 * Default preserves 3A order.
 * "recommended" places:
 *  0: insufficient_evidence (always visible & first)
 *  1: ready + effectivePriority === "high"
 *  2: normal / no semantic / fallback / superseded
 *  3: ready + effectivePriority === "low" (still visible in list!)
 * Preserving original 3A relative order inside each bucket.
 */
export function sortRecallItemsByRecommendation(
  items: RecallItem[],
  mode: RecallSortMode,
): RecallItem[] {
  if (mode === "default") return items;
  const rank = (item: RecallItem): number => {
    if (item.evidenceStatus === "insufficient_evidence") return 0;
    if (item.semantic?.status === "ready") {
      if (item.semantic.effectivePriority === "high") return 1;
      if (item.semantic.effectivePriority === "low") return 3;
    }
    return 2;
  };
  return items
    .map((item, idx) => ({ item, idx, bucket: rank(item) }))
    .sort((a, b) => a.bucket - b.bucket || a.idx - b.idx)
    .map((entry) => entry.item);
}

export function formatPriorityLabel(priority: SemanticPriority | null): string {
  switch (priority) {
    case "high":
      return "建议先读";
    case "normal":
      return "常规";
    case "low":
      return "可稍后";
    default:
      return "首次阅读";
  }
}

export function formatLocalReason(reason: SemanticLocalReason | null): string {
  switch (reason) {
    case "disabled":
      return "AI 语义功能已关闭，当前仅展示本机证据";
    case "not_configured":
      return "未配置 API Key 或缺少 llm 依赖，当前仅展示本机证据";
    case "no_change":
      return "当前版本对内无须模型解释的变化（有效 / 零差量）";
    case "not_in_baseline":
      return "所选基准快照上无该主张的实际绑定";
    case "insufficient_evidence":
      return "必要证据缺失、受限（409）或不足，已保持本机结果，不外发任何代码";
    case "policy_blocked":
      return "必要内容命中敏感信息或路径披露拦截策略，禁止外发";
    case "insufficient_context":
      return "必要片段超出单次外发字节预算且无法再裁剪，请直接查看本机 Diff";
    default:
      return "仅本机展示";
  }
}

export function formatFallbackReason(reason: SemanticFallbackReason | null): string {
  switch (reason) {
    case "timeout":
      return "供应商响应超时（30 秒）";
    case "rate_limited":
      return "供应商触发限流";
    case "provider_auth":
      return "供应商认证失败";
    case "provider_error":
      return "供应商请求出错";
    case "refused":
      return "模型拒绝回答";
    case "incomplete":
      return "模型输出未完成";
    case "invalid_output":
      return "模型输出未通过结构或安全边界校验";
    case "invalid_citation":
      return "模型引用了白名单之外的证据别名";
    case "policy_blocked":
      return "响应命中内容安全策略";
    case "interrupted":
      return "服务重启或取消中断了在途任务";
    default:
      return "语义复核已降级";
  }
}

const POLICY_DIAGNOSTIC_LABELS: Record<string, string> = {
  "policy:api_key": "命中 API Key 保护",
  "policy:secret_pattern": "命中凭据模式保护",
  "policy:home_path": "命中用户主目录路径",
  "policy:absolute_path": "命中绝对路径规则",
  "policy:repo_file_path": "命中仓库文件路径",
  "policy:engineering_path": "命中源码路径后缀",
  "policy:relative_path": "命中相对路径规则",
  "policy:private_segment": "命中私密目录/文件名",
  "policy:evidence_path": "命中证据路径保护",
  "policy:unapproved_request": "请求体未通过发送前校验",
  "policy:evidence_unavailable": "证据不可读取",
  "policy:fingerprint": "快照指纹不匹配",
  "policy:remote_address": "目标地址不在允许范围",
  "policy:scope_tag": "范围标识校验失败",
  "policy:dispatch_state": "任务调度状态异常",
  "policy:provider_settings": "模型配置未就绪",
};

export function formatPolicyDiagnostic(code: string): string | null {
  const label = POLICY_DIAGNOSTIC_LABELS[code];
  if (label) return `${label} (${code})`;
  if (code.startsWith("policy:")) return `命中安全披露策略 (${code})`;
  return null;
}

export function formatValidationDetail(detail: string | null | undefined): string {
  if (!detail) return "";
  const policyText = formatPolicyDiagnostic(detail);
  if (policyText) return policyText;
  if (detail.startsWith("schema:")) return `JSON 结构校验未通过 (${detail})`;
  if (detail.startsWith("citation:")) return `证据引用校验未通过 (${detail})`;
  if (detail.startsWith("rule:")) return `输出规则校验未通过 (${detail})`;
  if (detail.startsWith("budget:")) return `超出输出预算 (${detail})`;
  if (detail.startsWith("provider:")) return `模型响应格式异常 (${detail})`;
  return detail;
}

export function formatOverrideReason(code: SemanticOverrideCode | null): string {
  switch (code) {
    case "contract_changed":
      return "存在契约变化，规则禁止降为「可稍后」";
    case "edge_changed":
      return "存在确定调用边增删，规则禁止降为「可稍后」";
    case "unknown_dimension":
      return "存在未知维度，规则禁止降为「可稍后」";
    case "incomplete_context":
      return "存在缺失侧或上下文裁剪，规则禁止降为「可稍后」";
    case "unsupported_low":
      return "降噪理由未覆盖双侧可读证据，规则提升为「常规」";
    default:
      return "";
  }
}

export function formatLimitationCode(code: SemanticLimitationCode): string {
  switch (code) {
    case "missing_side":
      return "部分事实仅单侧存在";
    case "unresolved":
      return "存在未解析调用观察";
    case "conflict":
      return "存在跨 Program 冲突观察";
    case "unknown_dimension":
      return "存在未知变化维度";
    case "excerpt_truncated":
      return "部分源码片段已按字节上限裁剪";
    case "optional_omitted":
      return "部分可选候选因预算或受限策略未外发";
  }
}

export function formatSemantic429Message(
  code: string,
  details?: { used?: number; limit?: number; resetsAt?: string | null },
): string {
  if (code === "RESOURCE_BUSY") {
    return "资源占用，可重试";
  }
  if (code === "SEMANTIC_IN_PROGRESS") {
    return "当前数据目录已有另一条在途语义请求（单并发限制），未扣除今日配额，请稍后使用当前票据重试。";
  }
  if (code === "SEMANTIC_QUOTA_EXCEEDED") {
    const used = details?.used ?? 10;
    const limit = details?.limit ?? 10;
    const reset = details?.resetsAt ? `，配额将于 ${details.resetsAt} 重置` : "";
    return `今日 UTC 外发配额已用尽（${used}/${limit}${reset}），请继续使用本机 3A 确定性召回与 Diff。`;
  }
  return "请求受限，请稍后重试。";
}
