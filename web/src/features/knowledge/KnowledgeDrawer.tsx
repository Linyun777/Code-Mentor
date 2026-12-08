import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  createKnowledgeClaim,
  createKnowledgeUnit,
  editKnowledgeClaim,
  editKnowledgeUnit,
} from "../../api/client";
import {
  queryKeys,
  useKnowledgeClaimHistoryQuery,
  useKnowledgeUnitDetailsQuery,
  useKnowledgeUnitsQuery,
  useSymbolsQuery,
} from "../../api/queries";
import type {
  AnchorKind,
  EvidenceRole,
  InvestigationSuggestedUnit,
  KnowledgeClaim,
  KnowledgeEvidenceRef,
  RecallItem,
  RecallReason,
  SemanticCitation,
  UnitKind,
} from "../../api/types";
import {
  toKnowledgeBindingInputs,
  type InvestigationAdoptedDraft,
  type SuggestedUnitMode,
} from "../investigation/investigationModel";
import { SemanticPanel } from "../semantic/SemanticPanel";
import {
  allowedRolesForAnchor,
  formatRoleLabel,
  formatUnitKindLabel,
  isRoleAnchorAllowed,
  MAX_BINDINGS_PER_CLAIM,
  MAX_CLAIM_TEXT_CHARS,
  MAX_CLAIMS_PER_UNIT,
  MAX_UNIT_TITLE_CHARS,
  prefillDraftBindingsFromRecallItem,
  unicodeLength,
  UNIT_KINDS,
  type DraftBinding,
} from "./knowledgeModel";
import { KnowledgeRecallView } from "./KnowledgeRecallView";

export interface ActiveWorkspaceAnchor {
  snapshotId: string;
  anchorKind: AnchorKind;
  anchorId: string;
  evidenceId: string | null;
  label: string;
  path: string;
  line: number;
}

function DrawerClaimHistory({ repoId, claimId }: { repoId: string; claimId: string }) {
  const query = useKnowledgeClaimHistoryQuery(repoId, claimId, true);
  if (query.isLoading) return <div className="text-[10px] text-muted">加载历史中...</div>;
  if (query.isError) return <div className="text-[10px] text-danger">{query.error.message}</div>;
  return (
    <div
      data-testid="drawer-claim-history"
      className="mt-1.5 space-y-1.5 border-t border-hairline pt-1.5 text-[10px]"
    >
      {(query.data?.items ?? []).map((ver) => (
        <div key={ver.claimVersionId} className="rounded-md border border-hairline bg-stage p-2">
          <div className="flex justify-between font-mono cm-tabular text-faint">
            <span>
              v{ver.versionNo} · {ver.authoredSnapshotId.slice(0, 8)}
            </span>
            <span>{ver.createdAt.slice(0, 10)}</span>
          </div>
          <p className="mt-0.5 text-ink whitespace-pre-wrap break-words">{ver.text}</p>
          {ver.reviews.length > 0 && (
            <div className="mt-0.5 font-mono cm-tabular text-ok">
              {ver.reviews.map((r) => `已审阅于 ${r.reviewedCommit.slice(0, 7)}`).join(" · ")}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export interface KnowledgeDrawerProps {
  open: boolean;
  onClose: () => void;
  embedded?: boolean;
  workbenchMode: "explore" | "changes";
  repoId: string | null;
  snapshotId: string | null;
  currentSnapshotId: string | null;
  changesBase: string | null;
  changesHead: string | null;
  activeAnchor: ActiveWorkspaceAnchor | null;
  sessionPathForRepo: string | null;
  onSaveSessionPath: (repoId: string, absPath: string) => void;
  onInspectEvidenceRef: (ref: KnowledgeEvidenceRef, label: string) => void;
  onInspectRecallReason: (reason: RecallReason, item: RecallItem) => void;
  onInspectSemanticCitation: (citation: SemanticCitation) => void;
  onInvestigateRecallItem?: (item: RecallItem, headSnapshotId: string) => void;
  onOpenAiSettings?: () => void;
  externalEditItem: RecallItem | null;
  onClearExternalEditItem: () => void;
  externalCandidateDraft?: InvestigationAdoptedDraft | null;
  onClearExternalCandidateDraft?: () => void;
}

interface CandidateDraftBannerState {
  kind: "edit_claim" | "create_claim";
  candidateId: string;
  snapshotId: string;
  suggestedAnchorSymbolId?: string;
  suggestedUnits?: InvestigationSuggestedUnit[];
  unitSelectionMode?: SuggestedUnitMode;
}

export function KnowledgeDrawer({
  open,
  onClose,
  embedded = false,
  workbenchMode,
  repoId,
  snapshotId,
  currentSnapshotId,
  changesBase,
  changesHead,
  activeAnchor,
  sessionPathForRepo,
  onSaveSessionPath,
  onInspectEvidenceRef,
  onInspectRecallReason,
  onInspectSemanticCitation,
  onInvestigateRecallItem,
  onOpenAiSettings,
  externalEditItem,
  onClearExternalEditItem,
  externalCandidateDraft = null,
  onClearExternalCandidateDraft,
}: KnowledgeDrawerProps) {
  const queryClient = useQueryClient();
  const [subtab, setSubtab] = useState<"units" | "recall">("units");
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [recallUnitFilter, setRecallUnitFilter] = useState<string | null>(null);
  const [preferPersonalRecall, setPreferPersonalRecall] = useState(false);

  // Create unit state
  const [showCreateUnit, setShowCreateUnit] = useState(false);
  const [unitTitle, setUnitTitle] = useState("");
  const [unitKind, setUnitKind] = useState<UnitKind>("flow");
  const [unitSubmitting, setUnitSubmitting] = useState(false);
  const [unitError, setUnitError] = useState<ApiError | Error | null>(null);

  // Rename unit state
  const [renamingUnit, setRenamingUnit] = useState(false);
  const [renameTitle, setRenameTitle] = useState("");

  // Create / edit claim form state
  const [editingClaim, setEditingClaim] = useState<{
    claimId: string;
    expectedVersionId: string;
    unitId: string;
  } | null>(null);
  const [claimText, setClaimText] = useState("");
  const [draftBindings, setDraftBindings] = useState<DraftBinding[]>([]);
  const [selectedBindRole, setSelectedBindRole] = useState<EvidenceRole>("direct_impl");
  const [symbolPickerQuery, setSymbolPickerQuery] = useState("");
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimError, setClaimError] = useState<ApiError | Error | null>(null);
  const [justSavedUnitId, setJustSavedUnitId] = useState<string | null>(null);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [entrySemanticNonce, setEntrySemanticNonce] = useState<number | null>(null);
  const [draftSnapshotId, setDraftSnapshotId] = useState<string | null>(null);
  const [candidateBanner, setCandidateBanner] = useState<CandidateDraftBannerState | null>(null);

  const authorSnapshotId =
    workbenchMode === "changes" ? (changesHead ?? currentSnapshotId ?? snapshotId) : (snapshotId ?? currentSnapshotId);
  const effectiveClaimSnapshotId = draftSnapshotId ?? authorSnapshotId;

  const unitsQuery = useKnowledgeUnitsQuery(repoId, {}, open);
  const units = unitsQuery.data?.items ?? [];

  // Auto-select first unit when drawer opens and none selected (unless candidate draft requires explicit choice / unit creation).
  useEffect(() => {
    if (!open) return;
    if (
      candidateBanner?.kind === "create_claim" &&
      (candidateBanner.unitSelectionMode === "choose" ||
        candidateBanner.unitSelectionMode === "create_unit")
    ) {
      return;
    }
    if (selectedUnitId && units.some((u) => u.unitId === selectedUnitId)) return;
    setSelectedUnitId(units[0]?.unitId ?? null);
  }, [open, units, selectedUnitId, candidateBanner]);

  // Reset unit selection & entry semantic preview when repo changes.
  useEffect(() => {
    setSelectedUnitId(null);
    setRecallUnitFilter(null);
    setPreferPersonalRecall(false);
    setEditingClaim(null);
    setClaimError(null);
    setUnitError(null);
    setJustSavedUnitId(null);
    setEntrySemanticNonce(null);
    setDraftSnapshotId(null);
    setCandidateBanner(null);
  }, [repoId]);

  useEffect(() => {
    setEntrySemanticNonce(null);
  }, [open, activeAnchor?.snapshotId, activeAnchor?.anchorId]);

  // Handle external edit trigger from Changes Recall tab.
  useEffect(() => {
    if (!externalEditItem) return;
    setSubtab("units");
    setSelectedUnitId(externalEditItem.unitId);
    setEditingClaim({
      claimId: externalEditItem.claimId,
      expectedVersionId: externalEditItem.currentVersionId,
      unitId: externalEditItem.unitId,
    });
    setClaimText(externalEditItem.text);
    setDraftBindings(prefillDraftBindingsFromRecallItem(externalEditItem));
    setDraftSnapshotId(null);
    setCandidateBanner(null);
    setClaimError(null);
    setJustSavedUnitId(null);
    onClearExternalEditItem();
  }, [externalEditItem, onClearExternalEditItem]);

  // Handle read-only prefill from Stage 3C investigation candidate projection (zero writes until explicit submit).
  useEffect(() => {
    if (!externalCandidateDraft) return;
    setSubtab("units");
    setClaimError(null);
    setUnitError(null);
    setJustSavedUnitId(null);
    setClaimText(externalCandidateDraft.text);
    setDraftBindings(externalCandidateDraft.bindings);
    setDraftSnapshotId(externalCandidateDraft.snapshotId);

    if (externalCandidateDraft.kind === "edit_claim") {
      setShowCreateUnit(false);
      setSelectedUnitId(externalCandidateDraft.unitId);
      setEditingClaim({
        claimId: externalCandidateDraft.claimId,
        expectedVersionId: externalCandidateDraft.expectedVersionId,
        unitId: externalCandidateDraft.unitId,
      });
      setCandidateBanner({
        kind: "edit_claim",
        candidateId: externalCandidateDraft.candidateId,
        snapshotId: externalCandidateDraft.snapshotId,
      });
    } else {
      setEditingClaim(null);
      setCandidateBanner({
        kind: "create_claim",
        candidateId: externalCandidateDraft.candidateId,
        snapshotId: externalCandidateDraft.snapshotId,
        suggestedAnchorSymbolId: externalCandidateDraft.suggestedAnchorSymbolId,
        suggestedUnits: externalCandidateDraft.suggestedUnits,
        unitSelectionMode: externalCandidateDraft.unitSelectionMode,
      });
      if (externalCandidateDraft.unitSelectionMode === "preselected") {
        setSelectedUnitId(externalCandidateDraft.preselectedUnitId);
        setShowCreateUnit(false);
      } else if (externalCandidateDraft.unitSelectionMode === "choose") {
        setSelectedUnitId(null);
        setShowCreateUnit(false);
      } else {
        setSelectedUnitId(null);
        setShowCreateUnit(true);
      }
    }
    onClearExternalCandidateDraft?.();
  }, [externalCandidateDraft, onClearExternalCandidateDraft]);

  const unitDetailsQuery = useKnowledgeUnitDetailsQuery(
    repoId,
    selectedUnitId,
    open && subtab === "units",
  );
  const unitDetails = unitDetailsQuery.data ?? null;

  const pickerSymbolsQuery = useSymbolsQuery(
    effectiveClaimSnapshotId,
    { q: symbolPickerQuery.trim(), packageId: null, kind: null, ignoreCase: true },
  );
  const pickerSymbols =
    open && subtab === "units" && symbolPickerQuery.trim().length > 0
      ? (pickerSymbolsQuery.data?.pages.flatMap((p) => p.items).slice(0, 8) ?? [])
      : [];

  if (!open) return null;

  const candidateAnchorSymbolId =
    candidateBanner?.kind === "create_claim" ? (candidateBanner.suggestedAnchorSymbolId ?? null) : null;

  const handleCreateUnit = async (event: FormEvent) => {
    event.preventDefault();
    if (!repoId || !effectiveClaimSnapshotId) return;
    const anchorSymId =
      candidateAnchorSymbolId ??
      (activeAnchor &&
      activeAnchor.anchorKind === "symbol" &&
      activeAnchor.snapshotId === effectiveClaimSnapshotId
        ? activeAnchor.anchorId
        : null);
    if (!anchorSymId) {
      setUnitError(new Error("请先在当前快照中选中一个符号作为知识单元锚点。"));
      return;
    }
    setUnitSubmitting(true);
    setUnitError(null);
    try {
      const created = await createKnowledgeUnit(repoId, {
        title: unitTitle,
        kind: unitKind,
        snapshotId: effectiveClaimSnapshotId,
        anchorSymbolId: anchorSymId,
      });
      setUnitTitle("");
      setShowCreateUnit(false);
      setSelectedUnitId(created.unitId);
      setCandidateBanner((prev) =>
        prev && prev.kind === "create_claim"
          ? { ...prev, unitSelectionMode: "preselected" }
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.knowledgeAll(repoId) });
    } catch (err) {
      setUnitError(err instanceof Error ? err : new Error("创建知识单元失败"));
    } finally {
      setUnitSubmitting(false);
    }
  };

  const handleRenameUnit = async (event: FormEvent) => {
    event.preventDefault();
    if (!repoId || !unitDetails) return;
    setUnitSubmitting(true);
    setUnitError(null);
    try {
      await editKnowledgeUnit(repoId, unitDetails.unitId, {
        title: renameTitle,
        expectedUnitRevision: unitDetails.unitRevision,
      });
      setRenamingUnit(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.knowledgeAll(repoId) });
    } catch (err) {
      setUnitError(err instanceof Error ? err : new Error("重命名失败"));
      if (err instanceof ApiError && err.code === "UNIT_CONFLICT") {
        void unitDetailsQuery.refetch();
      }
    } finally {
      setUnitSubmitting(false);
    }
  };

  const addDraftBinding = (binding: DraftBinding) => {
    setClaimError(null);
    if (!isRoleAnchorAllowed(binding.role, binding.anchorKind)) {
      setClaimError(new Error(`角色 ${formatRoleLabel(binding.role)} 仅支持绑定符号声明，不支持站点。`));
      return;
    }
    setDraftBindings((prev) => {
      if (prev.length >= MAX_BINDINGS_PER_CLAIM) return prev;
      if (prev.some((b) => b.role === binding.role && b.evidenceId === binding.evidenceId)) {
        return prev;
      }
      return [...prev, binding];
    });
  };

  const handleAddActiveAnchor = () => {
    if (!activeAnchor || !activeAnchor.evidenceId) {
      setClaimError(new Error("当前未选中可绑定的源码证据（请先点击图节点、符号或调用边）。"));
      return;
    }
    if (effectiveClaimSnapshotId && activeAnchor.snapshotId !== effectiveClaimSnapshotId) {
      setClaimError(new Error("当前选中证据不属于目标快照，请先在当前快照中选择符号或站点。"));
      return;
    }
    const allowed = allowedRolesForAnchor(activeAnchor.anchorKind);
    const role = allowed.includes(selectedBindRole) ? selectedBindRole : allowed[0];
    addDraftBinding({
      role,
      anchorKind: activeAnchor.anchorKind,
      anchorId: activeAnchor.anchorId,
      evidenceId: activeAnchor.evidenceId,
      path: activeAnchor.path,
      line: activeAnchor.line,
      availability: "available",
    });
  };

  const startEditClaimFromUnit = (claim: KnowledgeClaim) => {
    if (!unitDetails) return;
    setEditingClaim({
      claimId: claim.claimId,
      expectedVersionId: claim.currentVersion.claimVersionId,
      unitId: unitDetails.unitId,
    });
    setClaimText(claim.currentVersion.text);
    setDraftBindings(
      claim.currentVersion.bindings.map((b) => ({
        role: b.role,
        anchorKind: b.evidence.anchorKind,
        anchorId: b.evidence.anchorId,
        evidenceId: b.evidence.evidenceId,
        path: b.evidence.path,
        line: b.evidence.range.startLineNumber,
        availability: b.evidence.availability,
      })),
    );
    setClaimError(null);
    setJustSavedUnitId(null);
  };

  const handleSubmitClaim = async (event: FormEvent) => {
    event.preventDefault();
    if (!repoId || !selectedUnitId || !effectiveClaimSnapshotId) return;
    const trimmedLen = unicodeLength(claimText);
    if (trimmedLen < 1 || trimmedLen > MAX_CLAIM_TEXT_CHARS) {
      setClaimError(new Error(`主张正文长度须在 1–${MAX_CLAIM_TEXT_CHARS} 字符之间。`));
      return;
    }
    if (draftBindings.length === 0) {
      setClaimError(new Error("请至少绑定 1 条源码证据。"));
      return;
    }
    setClaimSubmitting(true);
    setClaimError(null);
    setJustSavedUnitId(null);
    try {
      const bindingsPayload = toKnowledgeBindingInputs(draftBindings);
      if (editingClaim) {
        await editKnowledgeClaim(repoId, editingClaim.claimId, {
          text: claimText,
          snapshotId: effectiveClaimSnapshotId,
          bindings: bindingsPayload,
          expectedVersionId: editingClaim.expectedVersionId,
        });
      } else {
        await createKnowledgeClaim(repoId, selectedUnitId, {
          text: claimText,
          snapshotId: effectiveClaimSnapshotId,
          bindings: bindingsPayload,
        });
      }
      // Clear draft only after server confirms write.
      const targetUnit = editingClaim?.unitId ?? selectedUnitId;
      setEditingClaim(null);
      setClaimText("");
      setDraftBindings([]);
      setSymbolPickerQuery("");
      setDraftSnapshotId(null);
      setCandidateBanner(null);
      setJustSavedUnitId(targetUnit);
      void queryClient.invalidateQueries({ queryKey: queryKeys.knowledgeAll(repoId) });
    } catch (err) {
      // Preserve draft on SENSITIVE_CONTENT / CLAIM_CONFLICT / validation error!
      setClaimError(err instanceof Error ? err : new Error("保存主张失败"));
      if (err instanceof ApiError && err.code === "CLAIM_CONFLICT") {
        void unitDetailsQuery.refetch();
      }
    } finally {
      setClaimSubmitting(false);
    }
  };

  const handleOpenEvidenceRef = (ref: KnowledgeEvidenceRef, label: string) => {
    onInspectEvidenceRef(ref, label);
  };

  return (
    <aside
      data-testid="knowledge-drawer"
      aria-label="Knowledge 抽屉"
      className={
        embedded
          ? "flex min-h-0 flex-1 flex-col bg-surface"
          : "cm-shadow-float fixed inset-y-11 right-0 z-40 flex w-full max-w-[460px] flex-col border-l border-hairline bg-surface"
      }
    >
      {/* Drawer Header */}
      <div className="flex items-center justify-between border-b border-hairline bg-stage px-3 py-1.5">
        <div className="flex items-center gap-2">
          {!embedded && (
            <span className="text-xs font-semibold text-ink">Knowledge 基线与审阅</span>
          )}
          <div className="inline-flex rounded-lg border border-hairline bg-subtle p-0.5 text-[10px]">
            <button
              type="button"
              data-testid="knowledge-subtab-units"
              onClick={() => setSubtab("units")}
              className={`cm-pressable rounded-md px-2 py-0.5 ${
                subtab === "units"
                  ? "bg-surface text-ink font-medium cm-shadow-control"
                  : "text-muted hover:text-ink"
              }`}
            >
              单元与主张
            </button>
            <button
              type="button"
              data-testid="knowledge-subtab-recall"
              onClick={() => setSubtab("recall")}
              className={`cm-pressable rounded-md px-2 py-0.5 ${
                subtab === "recall"
                  ? "bg-surface text-ink font-medium cm-shadow-control"
                  : "text-muted hover:text-ink"
              }`}
            >
              审阅与召回
            </button>
          </div>
        </div>
        {!embedded && (
          <button
            type="button"
            data-testid="close-knowledge-drawer-btn"
            onClick={onClose}
            className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2 py-0.5 text-[11px] text-muted hover:text-ink"
          >
            关闭
          </button>
        )}
      </div>

      {/* Subtab 1: Units & Claims */}
      {subtab === "units" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 space-y-3 text-xs">
          {!repoId ? (
            <div className="p-4 text-center text-faint">请先导入并选择一个仓库。</div>
          ) : (
            <>
              {/* Explore Entry Explanation (Stage 3B: works without any personal baseline) */}
              {workbenchMode === "explore" && (
                <div
                  data-testid="entry-semantic-section"
                  className="rounded-lg border border-hairline bg-stage p-2.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-ink">
                      入口说明（单快照 AI 预览）
                    </span>
                    <button
                      type="button"
                      data-testid="entry-semantic-preview-btn"
                      disabled={
                        !authorSnapshotId ||
                        !activeAnchor ||
                        activeAnchor.anchorKind !== "symbol" ||
                        activeAnchor.snapshotId !== authorSnapshotId
                      }
                      onClick={() => setEntrySemanticNonce(Date.now())}
                      className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent-tint-strong disabled:opacity-40"
                    >
                      预览入口说明
                    </button>
                  </div>
                  <div className="truncate font-mono text-[10px] cm-tabular text-muted">
                    {activeAnchor && activeAnchor.anchorKind === "symbol"
                      ? `当前入口：${activeAnchor.label} (${activeAnchor.path}:${activeAnchor.line})`
                      : "选中符号后可预览入口说明"}
                  </div>
                  {entrySemanticNonce !== null &&
                    authorSnapshotId &&
                    activeAnchor &&
                    activeAnchor.anchorKind === "symbol" &&
                    activeAnchor.snapshotId === authorSnapshotId && (
                      <SemanticPanel
                        repoId={repoId}
                        subject={{
                          kind: "entry",
                          snapshotId: authorSnapshotId,
                          symbolId: activeAnchor.anchorId,
                        }}
                        subjectKey={`${repoId}:entry:${authorSnapshotId}:${activeAnchor.anchorId}:${entrySemanticNonce}`}
                        autoAction="preview"
                        onClose={() => setEntrySemanticNonce(null)}
                        onInspectCitation={onInspectSemanticCitation}
                        onOpenAiSettings={onOpenAiSettings}
                      />
                    )}
                </div>
              )}

              {/* Adopted Candidate Prefill Banner (zero writes until explicit submit) */}
              {candidateBanner && (
                <div
                  data-testid="candidate-prefill-banner"
                  data-candidate-id={candidateBanner.candidateId}
                  data-suggested-action={candidateBanner.kind}
                  data-unit-selection-mode={candidateBanner.unitSelectionMode ?? ""}
                  className="rounded-lg border border-accent-border bg-accent-tint p-2.5 text-[11px] text-ink space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-accent">
                      已预填调查候选 {candidateBanner.candidateId}（
                      {candidateBanner.kind === "edit_claim" ? "修订原主张" : "新建主张草稿"}）
                    </span>
                    <button
                      type="button"
                      data-testid="dismiss-candidate-prefill-btn"
                      onClick={() => {
                        setCandidateBanner(null);
                        setDraftSnapshotId(null);
                      }}
                      className="text-[10px] text-muted hover:text-ink"
                    >
                      忽略提示
                    </button>
                  </div>
                  <div className="text-[10px] text-muted">
                    当前仅本地预填，尚未写入知识库；请核对正文与绑定后点击下方保存（保存后需单独人工审阅）。
                  </div>

                  {candidateBanner.kind === "create_claim" &&
                    candidateBanner.unitSelectionMode === "choose" &&
                    candidateBanner.suggestedUnits && (
                      <div
                        data-testid="candidate-unit-chooser"
                        className="space-y-1 rounded-md border border-accent-border bg-surface p-2"
                      >
                        <div className="text-[10px] font-medium text-accent cm-tabular">
                          找到 {candidateBanner.suggestedUnits.length} 个匹配锚点的未满知识单元，请选择归属单元：
                        </div>
                        {candidateBanner.suggestedUnits.map((u) => (
                          <button
                            key={u.unitId}
                            type="button"
                            data-testid="candidate-suggested-unit-btn"
                            data-unit-id={u.unitId}
                            onClick={() => {
                              setSelectedUnitId(u.unitId);
                              setCandidateBanner((prev) =>
                                prev ? { ...prev, unitSelectionMode: "preselected" } : prev,
                              );
                            }}
                            className={`flex w-full items-center justify-between rounded-md border px-2 py-1 text-left text-[10px] ${
                              selectedUnitId === u.unitId
                                ? "border-accent bg-accent-tint text-accent font-medium"
                                : "border-hairline bg-stage text-ink hover:border-hairline-strong"
                            }`}
                          >
                            <span className="truncate font-medium">{u.title}</span>
                            <span className="shrink-0 font-mono cm-tabular text-faint">
                              {u.claimCount}/{MAX_CLAIMS_PER_UNIT}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                  {candidateBanner.kind === "create_claim" &&
                    candidateBanner.unitSelectionMode === "create_unit" && (
                      <div
                        data-testid="candidate-create-unit-guide"
                        className="rounded-md border border-warn-border bg-warn-tint px-2 py-1.5 text-[10px] text-warn"
                      >
                        当前目标快照及锚点尚无可用的未满知识单元；已为你展开下方原 3A「新建单元」表单并预绑目标锚点，创建单元后即可直接保存已预填的主张草稿。
                      </div>
                    )}
                </div>
              )}

              {/* Unit Selector + Create Toggle */}
              <div className="space-y-2 rounded-lg border border-hairline bg-stage p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-muted">知识单元</span>
                  <div className="flex items-center gap-1.5">
                    {unitDetails && (
                      <button
                        type="button"
                        data-testid="rename-unit-toggle-btn"
                        onClick={() => {
                          setRenamingUnit((v) => !v);
                          setRenameTitle(unitDetails.title);
                          setUnitError(null);
                        }}
                        className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2 py-0.5 text-[10px] text-muted hover:text-ink"
                      >
                        重命名
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="new-unit-toggle-btn"
                      onClick={() => {
                        setShowCreateUnit((v) => !v);
                        setUnitError(null);
                      }}
                      className="cm-pressable rounded-md border border-accent-border bg-accent-tint px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent-tint-strong"
                    >
                      {showCreateUnit ? "取消新建" : "+ 新建单元"}
                    </button>
                  </div>
                </div>

                <select
                  data-testid="knowledge-unit-select"
                  value={selectedUnitId ?? ""}
                  onChange={(e) => {
                    setSelectedUnitId(e.target.value || null);
                    setEditingClaim(null);
                    setJustSavedUnitId(null);
                  }}
                  disabled={units.length === 0}
                  className="cm-select w-full rounded-md border border-hairline-strong bg-surface px-2 py-1.5 text-xs text-ink focus:border-accent focus:outline-none disabled:opacity-45"
                >
                  {units.length === 0 ? (
                    <option value="">暂无知识单元，点击上方新建</option>
                  ) : (
                    units.map((u) => (
                      <option key={u.unitId} value={u.unitId}>
                        [{formatUnitKindLabel(u.kind)}] {u.title} ({u.claimCount}/{MAX_CLAIMS_PER_UNIT})
                      </option>
                    ))
                  )}
                </select>

                {unitError && (
                  <div
                    data-testid="unit-form-error"
                    data-error-code={unitError instanceof ApiError ? unitError.code : "ERROR"}
                    className="rounded-md border border-danger-border bg-danger-tint px-2 py-1 text-[11px] text-danger"
                  >
                    {unitError instanceof ApiError ? `${unitError.code}: ` : ""}
                    {unitError.message}
                  </div>
                )}

                {renamingUnit && unitDetails && (
                  <form onSubmit={(e) => void handleRenameUnit(e)} className="flex gap-1.5">
                    <input
                      type="text"
                      data-testid="rename-unit-input"
                      value={renameTitle}
                      onChange={(e) => setRenameTitle(e.target.value)}
                      maxLength={MAX_UNIT_TITLE_CHARS}
                      className="min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-xs text-ink focus:border-accent focus:outline-none"
                    />
                    <button
                      type="submit"
                      data-testid="rename-unit-submit-btn"
                      disabled={unitSubmitting || unicodeLength(renameTitle) < 1}
                      className="cm-pressable rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                    >
                      保存标题
                    </button>
                  </form>
                )}

                {showCreateUnit && (
                  <form
                    onSubmit={(e) => void handleCreateUnit(e)}
                    data-testid="create-unit-form"
                    className="space-y-2 border-t border-hairline pt-2"
                  >
                    <div className="flex gap-1.5">
                      <select
                        data-testid="create-unit-kind"
                        value={unitKind}
                        onChange={(e) => setUnitKind(e.target.value as UnitKind)}
                        className="cm-select rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink"
                      >
                        {UNIT_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {formatUnitKindLabel(k)}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        data-testid="create-unit-title"
                        placeholder="单元标题（1–120 字，如：交通衔接）"
                        value={unitTitle}
                        onChange={(e) => setUnitTitle(e.target.value)}
                        className="min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none"
                      />
                    </div>
                    <div className="text-[10px] text-muted font-mono cm-tabular truncate">
                      入口锚点：
                      {candidateAnchorSymbolId
                        ? `调查目标锚点 ${candidateAnchorSymbolId.slice(0, 12)}（快照 ${effectiveClaimSnapshotId?.slice(0, 8) ?? ""}）`
                        : activeAnchor && activeAnchor.anchorKind === "symbol"
                          ? `${activeAnchor.label} (${activeAnchor.path}:${activeAnchor.line})`
                          : "请先在工作台选中一个符号"}
                    </div>
                    <button
                      type="submit"
                      data-testid="create-unit-submit-btn"
                      disabled={unitSubmitting || unicodeLength(unitTitle) < 1}
                      className="cm-pressable w-full rounded-md bg-accent py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                    >
                      {unitSubmitting ? "创建中..." : "创建知识单元"}
                    </button>
                  </form>
                )}
              </div>

              {/* Just Saved Prompt -> Jump to First Review */}
              {justSavedUnitId && (
                <div
                  data-testid="claim-saved-banner"
                  className="flex items-center justify-between gap-2 rounded-lg border border-ok-border bg-ok-tint px-2.5 py-2 text-[11px] text-ink"
                >
                  <span>主张已写入本地库（新版本为未审阅状态）。</span>
                  <button
                    type="button"
                    data-testid="goto-first-review-btn"
                    onClick={() => {
                      setRecallUnitFilter(justSavedUnitId);
                      setPreferPersonalRecall(true);
                      setSubtab("recall");
                    }}
                    className="cm-pressable shrink-0 rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
                  >
                    预览并首审
                  </button>
                </div>
              )}

              {/* Unit Claims List (zero N+1 from GET K/units/{id}) */}
              {unitDetails && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-muted cm-tabular">
                    <span>
                      单元内主张（{unitDetails.claims.length}/{MAX_CLAIMS_PER_UNIT}）
                    </span>
                    <button
                      type="button"
                      data-testid="unit-goto-recall-btn"
                      onClick={() => {
                        setRecallUnitFilter(unitDetails.unitId);
                        setPreferPersonalRecall(false);
                        setSubtab("recall");
                      }}
                      className="text-accent hover:underline"
                    >
                      查看此单元召回/审阅 →
                    </button>
                  </div>

                  {unitDetails.claims.map((claim) => {
                    const ver = claim.currentVersion;
                    const rev = claim.latestReview;
                    const reviewedCurrent =
                      rev !== null && rev.claimVersionId === ver.claimVersionId;
                    const histOpen = expandedHistoryId === claim.claimId;
                    return (
                      <div
                        key={claim.claimId}
                        data-testid="unit-claim-card"
                        data-claim-id={claim.claimId}
                        className="rounded-lg border border-hairline bg-stage p-2.5 space-y-1.5"
                      >
                        <p className="text-xs text-ink whitespace-pre-wrap break-words">
                          {ver.text}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] cm-tabular">
                          <span className="rounded border border-hairline bg-surface px-1.5 py-0.25 text-muted">
                            v{ver.versionNo}
                          </span>
                          <span
                            data-testid="unit-claim-review-status"
                            className={`rounded border px-1.5 py-0.25 ${
                              reviewedCurrent
                                ? "border-ok-border bg-ok-tint text-ok"
                                : "border-hairline bg-surface text-muted"
                            }`}
                          >
                            {rev
                              ? reviewedCurrent
                                ? `已审阅于 ${rev.reviewedCommit.slice(0, 7)}`
                                : `当前版本未审阅（旧版审阅于 ${rev.reviewedCommit.slice(0, 7)}）`
                              : "未审阅"}
                          </span>
                        </div>

                        <div className="space-y-1">
                          {ver.bindings.map((b, i) => (
                            <div
                              key={`${b.role}:${b.evidence.evidenceId}:${i}`}
                              className="flex items-center justify-between gap-1.5 rounded-md border border-hairline bg-surface px-2 py-1 text-[10px]"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="shrink-0 font-mono text-[9px] text-faint">
                                  {formatRoleLabel(b.role)}
                                </span>
                                {b.role === "test" && (
                                  <span className="shrink-0 text-[9px] text-faint">
                                    测试源码 · 执行状态未知
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleOpenEvidenceRef(b.evidence, ver.text)}
                                  className="truncate font-mono cm-tabular text-accent hover:underline"
                                >
                                  {b.evidence.path}:{b.evidence.range.startLineNumber}
                                </button>
                              </div>
                              {b.evidence.availability === "blocked" && (
                                <span className="shrink-0 rounded border border-warn-border bg-warn-tint px-1 py-0.25 font-mono text-[9px] text-warn">
                                  受限 409
                                </span>
                              )}
                            </div>
                          ))}
                        </div>

                        <div className="flex items-center gap-3 pt-1 text-[10px]">
                          <button
                            type="button"
                            data-testid="unit-edit-claim-btn"
                            onClick={() => startEditClaimFromUnit(claim)}
                            className="text-accent hover:underline"
                          >
                            编辑新版本
                          </button>
                          <button
                            type="button"
                            onClick={() => setExpandedHistoryId(histOpen ? null : claim.claimId)}
                            className="text-muted hover:text-ink"
                          >
                            {histOpen ? "收起历史" : "版本历史"}
                          </button>
                        </div>

                        {histOpen && <DrawerClaimHistory repoId={repoId} claimId={claim.claimId} />}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Create / Edit Claim Form */}
              {selectedUnitId && effectiveClaimSnapshotId && (
                <form
                  onSubmit={(e) => void handleSubmitClaim(e)}
                  data-testid="claim-editor-form"
                  className="rounded-lg border border-hairline bg-stage p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-ink">
                      {editingClaim ? "编辑主张" : "新建工程主张"}
                    </span>
                    {editingClaim && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingClaim(null);
                          setClaimText("");
                          setDraftBindings([]);
                          setDraftSnapshotId(null);
                          setCandidateBanner(null);
                          setClaimError(null);
                        }}
                        className="text-[10px] text-muted hover:text-ink"
                      >
                        取消编辑
                      </button>
                    )}
                  </div>

                  <div>
                    <textarea
                      data-testid="claim-text-input"
                      rows={3}
                      placeholder="写下一条可由源码证据核对的工程主张（纯文本，1–2000 字符）..."
                      value={claimText}
                      onChange={(e) => setClaimText(e.target.value)}
                      className="w-full rounded-md border border-hairline-strong bg-surface p-2 text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none"
                    />
                    <div className="text-right font-mono text-[10px] cm-tabular text-faint">
                      {unicodeLength(claimText)} / {MAX_CLAIM_TEXT_CHARS}
                    </div>
                  </div>

                  {/* Add Binding from Current Selection */}
                  <div className="space-y-1.5 rounded-md border border-hairline bg-surface p-2">
                    <div className="flex items-center justify-between text-[10px] text-muted cm-tabular">
                      <span>
                        证据绑定（{draftBindings.length}/{MAX_BINDINGS_PER_CLAIM} · 快照{" "}
                        {effectiveClaimSnapshotId.slice(0, 8)}）
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <select
                        data-testid="binding-role-select"
                        value={selectedBindRole}
                        onChange={(e) => setSelectedBindRole(e.target.value as EvidenceRole)}
                        className="cm-select rounded-md border border-hairline-strong bg-stage px-1.5 py-1 text-[11px] text-ink"
                      >
                        {(activeAnchor
                          ? allowedRolesForAnchor(activeAnchor.anchorKind)
                          : (["direct_impl", "contract", "boundary", "test"] as EvidenceRole[])
                        ).map((role) => (
                          <option key={role} value={role}>
                            {formatRoleLabel(role)}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        data-testid="bind-current-anchor-btn"
                        disabled={!activeAnchor || !activeAnchor.evidenceId}
                        onClick={handleAddActiveAnchor}
                        className="cm-pressable min-w-0 flex-1 truncate rounded-md border border-accent-border bg-accent-tint px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent-tint-strong disabled:opacity-40"
                      >
                        {activeAnchor
                          ? `+ 绑定当前 ${activeAnchor.anchorKind === "site" ? "站点" : "符号"}：${activeAnchor.label}`
                          : "请先选中符号或调用边"}
                      </button>
                    </div>

                    {/* Quick Symbol Search Picker on Target Snapshot */}
                    <div className="space-y-1">
                      <input
                        type="search"
                        data-testid="binding-symbol-search"
                        placeholder="或搜索当前快照符号添加绑定..."
                        value={symbolPickerQuery}
                        onChange={(e) => setSymbolPickerQuery(e.target.value)}
                        className="w-full rounded-md border border-hairline-strong bg-stage px-2 py-1 text-[11px] text-ink placeholder:text-faint focus:border-accent focus:outline-none"
                      />
                      {pickerSymbols.length > 0 && (
                        <div className="max-h-28 overflow-y-auto space-y-0.5 rounded-md border border-hairline bg-stage p-1">
                          {pickerSymbols.map((sym) => (
                            <button
                              key={sym.id}
                              type="button"
                              data-testid="binding-symbol-option"
                              data-symbol-label={sym.label}
                              disabled={!sym.declEvidenceId}
                              onClick={() => {
                                if (!sym.declEvidenceId) return;
                                addDraftBinding({
                                  role: selectedBindRole,
                                  anchorKind: "symbol",
                                  anchorId: sym.id,
                                  evidenceId: sym.declEvidenceId,
                                  path: sym.path,
                                  line: sym.declRange.startLineNumber,
                                  availability: "available",
                                });
                                setSymbolPickerQuery("");
                              }}
                              className="flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left font-mono text-[10px] cm-tabular text-ink hover:bg-subtle"
                            >
                              <span className="truncate font-semibold">{sym.label}</span>
                              <span className="shrink-0 text-muted">
                                {sym.path}:{sym.declRange.startLineNumber}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Draft Bindings List */}
                    {draftBindings.length > 0 && (
                      <div className="space-y-1 pt-1">
                        {draftBindings.map((b, idx) => (
                          <div
                            key={`${b.role}:${b.evidenceId}:${idx}`}
                            data-testid="draft-binding-item"
                            className="flex items-center justify-between gap-1.5 rounded-md border border-hairline bg-stage px-2 py-1 text-[10px]"
                          >
                            <span className="truncate font-mono cm-tabular text-ink">
                              [{formatRoleLabel(b.role)} · {b.anchorKind}] {b.path}:{b.line}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setDraftBindings((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="shrink-0 text-danger hover:underline"
                            >
                              移除
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {claimError && (
                    <div
                      data-testid="claim-form-error"
                      data-error-code={claimError instanceof ApiError ? claimError.code : "ERROR"}
                      className="rounded-md border border-danger-border bg-danger-tint px-2 py-1.5 text-[11px] text-ink"
                    >
                      <span className="font-mono font-semibold text-danger">
                        {claimError instanceof ApiError ? claimError.code : "ERROR"}
                      </span>
                      ：{claimError.message}（当前编辑草稿已保留）
                    </div>
                  )}

                  <button
                    type="submit"
                    data-testid="claim-submit-btn"
                    disabled={claimSubmitting || unicodeLength(claimText) < 1 || draftBindings.length === 0}
                    className="cm-pressable w-full rounded-md bg-accent py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                  >
                    {claimSubmitting
                      ? "保存中..."
                      : editingClaim
                        ? "保存为新版本"
                        : "创建主张"}
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      ) : (
        /* Subtab 2: Recall & Review */
        <KnowledgeRecallView
          repoId={repoId}
          defaultMode={preferPersonalRecall || workbenchMode === "explore" ? "personal" : "explicit"}
          allowModeSwitch={workbenchMode === "changes"}
          base={workbenchMode === "changes" ? changesBase : null}
          head={authorSnapshotId}
          unitIdFilter={recallUnitFilter}
          initialStatus={workbenchMode === "explore" || recallUnitFilter ? "all" : "attention"}
          sessionPathForRepo={sessionPathForRepo}
          onSaveSessionPath={onSaveSessionPath}
          onInspectReason={onInspectRecallReason}
          onInspectSemanticCitation={onInspectSemanticCitation}
          onInvestigateRecallItem={onInvestigateRecallItem}
          onOpenEvidenceRef={handleOpenEvidenceRef}
          onOpenAiSettings={onOpenAiSettings}
          onStartEditClaim={(item) => {
            setSubtab("units");
            setSelectedUnitId(item.unitId);
            setEditingClaim({
              claimId: item.claimId,
              expectedVersionId: item.currentVersionId,
              unitId: item.unitId,
            });
            setClaimText(item.text);
            setDraftBindings(prefillDraftBindingsFromRecallItem(item));
            setClaimError(null);
          }}
          onClearUnitFilter={() => setRecallUnitFilter(null)}
        />
      )}
    </aside>
  );
}
