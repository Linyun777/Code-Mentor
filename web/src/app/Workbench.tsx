import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ApiError, fetchGraph, submitImport } from "../api/client";
import { isResourceBusyError } from "../api/resourceBusy";
import {
  queryKeys,
  useAiSettingsQuery,
  useComparisonImpactQuery,
  useComparisonSummaryQuery,
  useGraphQuery,
  useImportRunQuery,
  useRepoHistoryQuery,
  useReposQuery,
  useRepoStatusQuery,
  useSnapshotQuery,
} from "../api/queries";
import type {
  EdgeChangeRow,
  FileChangeRow,
  GraphEdge,
  GraphNode,
  ImpactEdge,
  ImpactNode,
  InvestigationCitation,
  InvestigationSide,
  KnowledgeEvidenceRef,
  ObservationChangeRow,
  PackageView,
  RecallItem,
  RecallReason,
  SemanticCitation,
  SiteChangeRow,
  SourceRange,
  SymbolChangeRow,
  SymbolItem,
  SymbolRef,
  SymbolView,
} from "../api/types";
import type { ChangesTab } from "../features/changes/ChangesListPanel";
import {
  diffTargetFromCandidate,
  diffTargetFromEdge,
  diffTargetFromFile,
  diffTargetFromImpactEdge,
  diffTargetFromImpactNode,
  diffTargetFromObservation,
  diffTargetFromSite,
  diffTargetFromSymbol,
  hasZeroIndexedChanges,
  isImpactableEdge,
  isImpactableSymbol,
  nonImpactableEdgeReason,
  nonImpactableSymbolReason,
  resolveDefaultComparisonPair,
  type DiffTarget,
} from "../features/changes/changesModel";
import { CallsiteList } from "../features/graph/CallsiteList";
import { GraphCanvas, type GraphFilterState } from "../features/graph/GraphCanvas";
import {
  createCanvasFromGraph,
  mergeExpansion,
  type CanvasGraphState,
} from "../features/graph/graphModel";
import { ObservationsPanel } from "../features/graph/ObservationsPanel";
import type { ActiveWorkspaceAnchor } from "../features/knowledge/KnowledgeDrawer";
import {
  buildDefaultInvestigationQuestion,
  diffTargetFromInvestigationCitation,
  impactJumpFromInvestigationCitation,
  pickSingleSideInvestigationRef,
  type InvestigationAdoptedDraft,
  type InvestigationLaunchTarget,
} from "../features/investigation/investigationModel";
import {
  diffTargetFromRecallReason,
  impactJumpFromRecallReason,
} from "../features/knowledge/knowledgeModel";
import {
  diffTargetFromSemanticCitation,
  impactJumpFromSemanticCitation,
} from "../features/semantic/semanticModel";
import { CoverageDrawer } from "../features/repository/CoverageDrawer";
import { RepoPanel } from "../features/repository/RepoPanel";
import { AiSettingsDialog } from "../features/settings/AiSettingsDialog";
import { isAiFeatureActive } from "../features/settings/aiSettingsModel";
import { SourcePanel } from "../features/source/SourcePanel";
import { SymbolPanel } from "../features/symbols/SymbolPanel";
import { SplitHandle } from "../components/SplitHandle";
import {
  LAYOUT_BOUNDS,
  readLayoutSizes,
  writeLayoutSizes,
  type WorkbenchLayoutSizes,
} from "./layoutSizes";
import {
  readSessionActiveRun,
  readSessionInvestigationRun,
  readSessionRepoPath,
  saveSessionActiveRun,
  saveSessionInvestigationRun,
  saveSessionRepoPath,
  type SavedInvestigationRun,
} from "./sessionPaths";
import { useStageTheme } from "./theme";
import { readUrlSelection, writeUrlSelection, type WorkbenchMode } from "./urlState";

const LazyChangesModePane = lazy(() => import("../features/changes/ChangesModePane"));
const LazyKnowledgeDrawer = lazy(() =>
  import("../features/knowledge/KnowledgeDrawer").then((mod) => ({ default: mod.KnowledgeDrawer })),
);
const LazyInvestigationPanel = lazy(() =>
  import("../features/investigation/InvestigationPanel").then((mod) => ({
    default: mod.InvestigationPanel,
  })),
);

const DEFAULT_FILTERS: GraphFilterState = {
  direction: "in",
  depth: 1,
  crossPackage: true,
  kinds: ["call", "construct", "render"],
};

interface ActiveEvidence {
  evidenceId: string | null;
  label: string | null;
  highlightRange?: SourceRange | null;
}

function isFormFieldFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "SELECT") return true;
  if (tag === "TEXTAREA") return !target.classList.contains("inputarea");
  return target.isContentEditable;
}

export function Workbench() {
  const [stageTheme, toggleStageTheme] = useStageTheme();
  const queryClient = useQueryClient();
  const initialUrl = useRef(readUrlSelection()).current;
  const initialSavedRun = useRef(readSessionActiveRun()).current;
  const initialSavedInvestigation = useRef(readSessionInvestigationRun()).current;
  const restoredInitialInvestigation =
    initialSavedInvestigation &&
    (!initialUrl.repoId || initialUrl.repoId === initialSavedInvestigation.repoId)
      ? initialSavedInvestigation
      : null;

  const [mode, setMode] = useState<WorkbenchMode>(initialUrl.mode);

  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(
    initialUrl.repoId ?? initialSavedRun?.repoId ?? restoredInitialInvestigation?.repoId ?? null,
  );
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string | null>(
    initialUrl.snapshotId,
  );
  const [rootSymbolId, setRootSymbolId] = useState<string | null>(initialUrl.symbolId);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(initialUrl.symbolId);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [activeEvidence, setActiveEvidence] = useState<ActiveEvidence>({
    evidenceId: null,
    label: null,
  });

  const [filters, setFilters] = useState<GraphFilterState>(() => ({
    ...DEFAULT_FILTERS,
    depth: initialUrl.depth,
  }));
  const [includeTests, setIncludeTests] = useState<boolean>(initialUrl.includeTests);
  const [canvas, setCanvas] = useState<CanvasGraphState | null>(null);
  const [fitViewToken, setFitViewToken] = useState(1);
  const [expandingNodeId, setExpandingNodeId] = useState<string | null>(null);
  const expandAbortRef = useRef<AbortController | null>(null);

  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [observationsSymbol, setObservationsSymbol] = useState<GraphNode | SymbolItem | null>(null);
  const [exploreSourceExpanded, setExploreSourceExpanded] = useState(false);

  // Stage 2: Changes state
  const [selectedBase, setSelectedBase] = useState<string | null>(initialUrl.base);
  const [selectedHead, setSelectedHead] = useState<string | null>(initialUrl.head);
  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(initialUrl.changeId);
  const [impactChangeId, setImpactChangeId] = useState<string | null>(initialUrl.changeId);
  const [impactDepth, setImpactDepth] = useState<number>(2);
  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(null);
  const [selectedImpactNodeId, setSelectedImpactNodeId] = useState<string | null>(null);
  const [selectedImpactEdgeId, setSelectedImpactEdgeId] = useState<string | null>(null);
  const [nonImpactableNotice, setNonImpactableNotice] = useState<string | null>(null);
  const [diffTarget, setDiffTarget] = useState<DiffTarget>({ kind: "none" });
  const [changesTab, setChangesTab] = useState<ChangesTab>("symbols");
  const [observationSymbolFilter, setObservationSymbolFilter] = useState<string | null>(null);
  const [pendingComparisonPair, setPendingComparisonPair] = useState<{
    base: string;
    head: string;
  } | null>(null);
  const autoSwitchedEmptyTabPairRef = useRef<string | null>(null);

  // Stage 3A/3C: Shared Side Slot (Knowledge Drawer + Investigation Panel) & Cross-Baseline Impact Override
  const [sideSlotOpen, setSideSlotOpen] = useState(Boolean(restoredInitialInvestigation));
  const [sideSlotOverlay, setSideSlotOverlay] = useState(false);
  const [layoutSizes, setLayoutSizes] = useState<WorkbenchLayoutSizes>(() => readLayoutSizes());
  const exploreLeftRef = useRef<HTMLElement>(null);
  const exploreRightRef = useRef<HTMLElement>(null);
  const sideSlotRef = useRef<HTMLElement>(null);

  useEffect(() => {
    writeLayoutSizes(layoutSizes);
  }, [layoutSizes]);

  const updateLayoutSize = useCallback(
    (key: keyof WorkbenchLayoutSizes, value: number) => {
      setLayoutSizes((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
    },
    [],
  );

  const resetLayoutSize = useCallback((key: keyof WorkbenchLayoutSizes) => {
    setLayoutSizes((prev) => ({ ...prev, [key]: LAYOUT_BOUNDS[key].default }));
  }, []);
  const [sideSlotTab, setSideSlotTab] = useState<"knowledge" | "investigation">(
    restoredInitialInvestigation ? "investigation" : "knowledge",
  );
  const [externalEditItem, setExternalEditItem] = useState<RecallItem | null>(null);
  const [externalCandidateDraft, setExternalCandidateDraft] =
    useState<InvestigationAdoptedDraft | null>(null);
  const [investigationTarget, setInvestigationTarget] =
    useState<InvestigationLaunchTarget | null>(restoredInitialInvestigation?.target ?? null);
  const [restoredInvestigationRun, setRestoredInvestigationRun] =
    useState<SavedInvestigationRun | null>(restoredInitialInvestigation);
  const [selectedChangeLabel, setSelectedChangeLabel] = useState<string | null>(null);
  const [activeAnchor, setActiveAnchor] = useState<ActiveWorkspaceAnchor | null>(null);
  const [impactPairOverride, setImpactPairOverride] = useState<{
    base: string;
    head: string;
  } | null>(null);

  // Import state
  const [activeRunId, setActiveRunId] = useState<string | null>(initialSavedRun?.runId ?? null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ApiError | Error | null>(null);
  const [takeoverNotice, setTakeoverNotice] = useState<string | null>(null);
  const [pendingNewSnapshotId, setPendingNewSnapshotId] = useState<string | null>(null);
  const handledTerminalRunRef = useRef<string | null>(null);
  const preImportCurrentRef = useRef<Record<string, string | null>>({});
  const [sessionPathTick, setSessionPathTick] = useState(0);

  // Timing metrics for §4.2 observation (recorded for telemetry/E2E)
  const clickStartRef = useRef<number | null>(null);
  const [lastTimings, setLastTimings] = useState<{
    firstGraphMs: number | null;
    firstSourceMs: number | null;
  }>({ firstGraphMs: null, firstSourceMs: null });

  const aiSettingsQuery = useAiSettingsQuery();
  const aiActive = isAiFeatureActive(aiSettingsQuery.data);
  const reposQuery = useReposQuery();
  const repoStatusQuery = useRepoStatusQuery(selectedRepoId);
  const repoHistoryQuery = useRepoHistoryQuery(selectedRepoId);
  const importRunQuery = useImportRunQuery(activeRunId);
  const snapshotQuery = useSnapshotQuery(selectedSnapshotId);
  const baseSnapshotQuery = useSnapshotQuery(mode === "changes" ? selectedBase : null);
  const headSnapshotQuery = useSnapshotQuery(mode === "changes" ? selectedHead : null);

  const historyItems = useMemo(
    () => repoHistoryQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [repoHistoryQuery.data],
  );

  const comparisonPackages = useMemo<PackageView[]>(() => {
    const map = new Map<string, PackageView>();
    for (const pkg of baseSnapshotQuery.data?.packages ?? []) {
      map.set(pkg.packageId, pkg);
    }
    for (const pkg of headSnapshotQuery.data?.packages ?? []) {
      map.set(pkg.packageId, pkg);
    }
    return [...map.values()].sort((a, b) => a.packageId.localeCompare(b.packageId));
  }, [baseSnapshotQuery.data?.packages, headSnapshotQuery.data?.packages]);

  const comparisonSummaryQuery = useComparisonSummaryQuery(
    selectedRepoId,
    selectedBase,
    selectedHead,
    mode === "changes",
  );

  const effectiveImpactBase = impactPairOverride?.base ?? selectedBase;
  const effectiveImpactHead = impactPairOverride?.head ?? selectedHead;

  const comparisonImpactQuery = useComparisonImpactQuery(
    selectedRepoId,
    effectiveImpactBase,
    effectiveImpactHead,
    impactChangeId,
    impactDepth,
    mode === "changes" && Boolean(impactChangeId) && !nonImpactableNotice,
  );

  const graphParams = rootSymbolId
    ? {
        root: rootSymbolId,
        direction: filters.direction,
        depth: filters.depth,
        kinds: filters.kinds,
        crossPackage: filters.crossPackage,
        includeTests,
      }
    : null;
  const graphQuery = useGraphQuery(
    mode === "explore" ? selectedSnapshotId : null,
    mode === "explore" ? graphParams : null,
  );

  // Track latest known currentSnapshotId per repo for non-disruptive refresh comparison prompts.
  useEffect(() => {
    const status = repoStatusQuery.data;
    if (status && !activeRunId) {
      preImportCurrentRef.current[status.repoId] = status.currentSnapshotId;
    }
  }, [repoStatusQuery.data, activeRunId]);

  // Sync URL query parameters (strictly "/" + query params; never local filesystem paths).
  useEffect(() => {
    writeUrlSelection({
      mode,
      repoId: selectedRepoId,
      snapshotId: selectedSnapshotId,
      symbolId: rootSymbolId,
      depth: filters.depth,
      includeTests,
      base: selectedBase,
      head: selectedHead,
      changeId: selectedChangeId,
    });
  }, [
    mode,
    selectedRepoId,
    selectedSnapshotId,
    rootSymbolId,
    filters.depth,
    includeTests,
    selectedBase,
    selectedHead,
    selectedChangeId,
  ]);

  // Auto-select first repo on initial load when URL has none and no run is saved.
  useEffect(() => {
    if (selectedRepoId || !reposQuery.data?.items.length) return;
    setSelectedRepoId(reposQuery.data.items[0].repoId);
  }, [selectedRepoId, reposQuery.data]);

  // Recover active running import from repoStatus.lastRun after page reload if sessionStorage had none.
  useEffect(() => {
    const status = repoStatusQuery.data;
    if (!status) return;
    if (!selectedSnapshotId && status.currentSnapshotId) {
      setSelectedSnapshotId(status.currentSnapshotId);
    }
    if (!activeRunId && status.lastRun?.state === "running") {
      setActiveRunId(status.lastRun.id);
      saveSessionActiveRun({ runId: status.lastRun.id, repoId: status.repoId });
    }
  }, [repoStatusQuery.data, selectedSnapshotId, activeRunId]);

  // Default comparison pair in Changes mode when not set (or missing from current repo's history).
  useEffect(() => {
    if (mode !== "changes" || !selectedRepoId || historyItems.length === 0) return;
    const validIds = new Set(historyItems.map((item) => item.snapshotId));
    const hasValidPair =
      selectedBase && selectedHead && validIds.has(selectedBase) && validIds.has(selectedHead);
    if (hasValidPair) return;
    const defaults = resolveDefaultComparisonPair(historyItems);
    if (defaults) {
      setSelectedBase(defaults.base);
      setSelectedHead(defaults.head);
    }
  }, [mode, selectedRepoId, historyItems, selectedBase, selectedHead]);

  // When a pair has zero indexed TS changes but has tracked file changes (e.g. CSS-only), show Files tab automatically once per pair.
  useEffect(() => {
    if (mode !== "changes" || !selectedBase || !selectedHead) return;
    const summaryData = comparisonSummaryQuery.data;
    if (!summaryData || summaryData.base !== selectedBase || summaryData.head !== selectedHead) return;
    const pairKey = `${selectedRepoId}:${selectedBase}:${selectedHead}`;
    if (
      changesTab === "symbols" &&
      autoSwitchedEmptyTabPairRef.current !== pairKey &&
      hasZeroIndexedChanges(summaryData.summary) &&
      summaryData.summary.files.total > 0
    ) {
      autoSwitchedEmptyTabPairRef.current = pairKey;
      setChangesTab("files");
    }
  }, [mode, selectedRepoId, selectedBase, selectedHead, comparisonSummaryQuery.data, changesTab]);

  // Restore Diff target from restored URL changeId via impact root once impact loads.
  useEffect(() => {
    if (mode !== "changes" || !selectedChangeId || diffTarget.kind !== "none") return;
    const data = comparisonImpactQuery.data;
    if (!data || data.base !== selectedBase || data.head !== selectedHead) return;
    const rootNode = data.nodes.find((n) => data.roots.includes(n.id)) ?? data.nodes[0];
    if (rootNode) {
      setSelectedImpactNodeId(rootNode.id);
      setDiffTarget(diffTargetFromImpactNode(rootNode));
    }
  }, [mode, selectedChangeId, diffTarget.kind, comparisonImpactQuery.data, selectedBase, selectedHead]);

  // Handle import completion / failure transitions cleanly.
  useEffect(() => {
    const run = importRunQuery.data;
    if (!run || run.state === "running") return;
    if (handledTerminalRunRef.current === run.runId) return;
    handledTerminalRunRef.current = run.runId;

    saveSessionActiveRun(null);
    setTakeoverNotice(null);

    void queryClient.invalidateQueries({ queryKey: queryKeys.repos() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.repoStatus(run.repoId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.repoHistory(run.repoId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.knowledgeAll(run.repoId) });

    if (run.state === "published" && run.snapshotId) {
      if (run.repoId === selectedRepoId) {
        const previousCurrent = preImportCurrentRef.current[run.repoId] ?? selectedSnapshotId;
        if (!selectedSnapshotId) {
          setSelectedSnapshotId(run.snapshotId);
          setPendingNewSnapshotId(null);
        } else if (selectedSnapshotId !== run.snapshotId) {
          setPendingNewSnapshotId(run.snapshotId);
        }

        if (previousCurrent && previousCurrent !== run.snapshotId) {
          // Non-disruptive prompt in Changes mode; URL & Diff only switch on user click.
          setPendingComparisonPair({ base: previousCurrent, head: run.snapshotId });
        }
        preImportCurrentRef.current[run.repoId] = run.snapshotId;
      }
    } else if (run.state === "reused" && run.snapshotId) {
      if (run.repoId === selectedRepoId && !selectedSnapshotId) {
        setSelectedSnapshotId(run.snapshotId);
      }
    }
  }, [importRunQuery.data, queryClient, selectedRepoId, selectedSnapshotId]);

  // Clear saved run if backend returns 404 (e.g., fresh data dir across test runs).
  useEffect(() => {
    if (importRunQuery.error instanceof ApiError && importRunQuery.error.status === 404) {
      saveSessionActiveRun(null);
      setActiveRunId(null);
    }
  }, [importRunQuery.error]);

  // Reset Explore canvas whenever graphQuery delivers a fresh base graph.
  useEffect(() => {
    if (mode !== "explore" || !selectedSnapshotId || !rootSymbolId) {
      if (mode === "explore") setCanvas(null);
      return;
    }
    const data = graphQuery.data;
    if (!data || data.snapshotId !== selectedSnapshotId) return;
    if (!data.nodes.some((n) => n.id === rootSymbolId)) return;

    expandAbortRef.current?.abort();
    setExpandingNodeId(null);
    setCanvas(createCanvasFromGraph(data, rootSymbolId));
    setSelectedNodeId((prev) =>
      prev && data.nodes.some((n) => n.id === prev) ? prev : rootSymbolId,
    );
    setFitViewToken((token) => token + 1);

    setActiveEvidence((prev) => {
      if (prev.evidenceId) return prev;
      const rootNode = data.nodes.find((n) => n.id === rootSymbolId);
      if (rootNode?.declEvidenceId) {
        return {
          evidenceId: rootNode.declEvidenceId,
          label: `${rootNode.path}:${rootNode.declRange.startLineNumber}`,
        };
      }
      return prev;
    });
  }, [mode, graphQuery.data, selectedSnapshotId, rootSymbolId]);

  const clearExploreSelection = useCallback(() => {
    expandAbortRef.current?.abort();
    setExpandingNodeId(null);
    setRootSymbolId(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setActiveEvidence({ evidenceId: null, label: null });
    setActiveAnchor(null);
    setCanvas(null);
    setObservationsSymbol(null);
    setPendingNewSnapshotId(null);
  }, []);

  const clearChangesSelection = useCallback(() => {
    setSelectedChangeId(null);
    setSelectedChangeLabel(null);
    setImpactChangeId(null);
    setImpactPairOverride(null);
    setSelectedSiteId(null);
    setSelectedImpactNodeId(null);
    setSelectedImpactEdgeId(null);
    setNonImpactableNotice(null);
    setDiffTarget({ kind: "none" });
    setObservationSymbolFilter(null);
  }, []);

  const clearSavedInvestigationRun = useCallback(() => {
    saveSessionInvestigationRun(null);
    setRestoredInvestigationRun(null);
  }, []);

  const closeSideSlot = useCallback(() => {
    setSideSlotOpen(false);
    clearSavedInvestigationRun();
  }, [clearSavedInvestigationRun]);

  const handleOpenAiSettings = useCallback(() => {
    setAiSettingsOpen(true);
  }, []);

  // Exit Explore full-width source expansion when leaving Explore mode.
  useEffect(() => {
    if (mode !== "explore") {
      setExploreSourceExpanded(false);
    }
  }, [mode]);

  // Keyboard Escape closes modal dialogs first, then open drawers, then restores expanded source pane.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (aiSettingsOpen) {
        setAiSettingsOpen(false);
      } else if (coverageOpen) {
        setCoverageOpen(false);
      } else if (observationsSymbol) {
        setObservationsSymbol(null);
      } else if (sideSlotOpen) {
        closeSideSlot();
      } else if (
        mode === "explore" &&
        exploreSourceExpanded &&
        !isFormFieldFocused(event.target)
      ) {
        setExploreSourceExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    aiSettingsOpen,
    coverageOpen,
    observationsSymbol,
    sideSlotOpen,
    closeSideSlot,
    mode,
    exploreSourceExpanded,
  ]);

  const handleSelectRepo = useCallback(
    (repoId: string) => {
      if (repoId === selectedRepoId) return;
      clearExploreSelection();
      clearChangesSelection();
      clearSavedInvestigationRun();
      setInvestigationTarget(null);
      setExternalCandidateDraft(null);
      setSelectedRepoId(repoId);
      const repo = reposQuery.data?.items.find((item) => item.repoId === repoId);
      setSelectedSnapshotId(repo?.currentSnapshotId ?? null);
      setSelectedBase(null);
      setSelectedHead(null);
      setPendingComparisonPair(null);
      setCoverageOpen(false);
      setSubmitError(null);
      setTakeoverNotice(null);
    },
    [selectedRepoId, clearExploreSelection, clearChangesSelection, clearSavedInvestigationRun, reposQuery.data],
  );

  const handleSwitchToNewSnapshot = useCallback(
    (snapshotId: string) => {
      clearExploreSelection();
      setSelectedSnapshotId(snapshotId);
    },
    [clearExploreSelection],
  );

  const handleSubmitImport = useCallback(
    async (absPath: string) => {
      setIsSubmitting(true);
      setSubmitError(null);
      setTakeoverNotice(null);
      try {
        const accepted = await submitImport(absPath);
        saveSessionRepoPath(accepted.repoId, absPath);
        saveSessionActiveRun(accepted);
        setSessionPathTick((t) => t + 1);
        handledTerminalRunRef.current = null;

        const known = reposQuery.data?.items.find((r) => r.repoId === accepted.repoId);
        if (known) {
          preImportCurrentRef.current[accepted.repoId] = known.currentSnapshotId;
        }

        if (accepted.repoId !== selectedRepoId) {
          clearExploreSelection();
          clearChangesSelection();
          setSelectedRepoId(accepted.repoId);
          setSelectedSnapshotId(known?.currentSnapshotId ?? null);
          setSelectedBase(null);
          setSelectedHead(null);
          setPendingComparisonPair(null);
        }
        setActiveRunId(accepted.runId);
        void queryClient.invalidateQueries({ queryKey: queryKeys.repos() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.repoStatus(accepted.repoId) });
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.status === 409 &&
          error.code === "IMPORT_IN_PROGRESS" &&
          error.body.runId &&
          error.body.repoId
        ) {
          saveSessionRepoPath(error.body.repoId, absPath);
          saveSessionActiveRun({ runId: error.body.runId, repoId: error.body.repoId });
          setSessionPathTick((t) => t + 1);
          handledTerminalRunRef.current = null;
          if (error.body.repoId !== selectedRepoId) {
            clearExploreSelection();
            clearChangesSelection();
            setSelectedRepoId(error.body.repoId);
            const known = reposQuery.data?.items.find((r) => r.repoId === error.body.repoId);
            setSelectedSnapshotId(known?.currentSnapshotId ?? null);
            setSelectedBase(null);
            setSelectedHead(null);
          }
          setActiveRunId(error.body.runId);
          setTakeoverNotice(
            `该仓库已有活动导入任务（run ${error.body.runId.slice(0, 8)}），已自动切换跟踪进度。`,
          );
        } else {
          setSubmitError(error instanceof Error ? error : new Error("导入请求失败"));
        }
      } finally {
        setIsSubmitting(false);
      }
    },
    [selectedRepoId, clearExploreSelection, clearChangesSelection, reposQuery.data, queryClient],
  );

  const handleRetryImport = useCallback((): boolean => {
    const saved = readSessionRepoPath(selectedRepoId);
    if (!saved) return false;
    void handleSubmitImport(saved);
    return true;
  }, [selectedRepoId, handleSubmitImport]);

  // --- Explore Handlers ---
  const handleSelectSymbol = useCallback(
    (symbol: SymbolView | SymbolItem) => {
      clickStartRef.current = performance.now();
      setLastTimings({ firstGraphMs: null, firstSourceMs: null });
      expandAbortRef.current?.abort();
      setExpandingNodeId(null);
      if (symbol.id !== rootSymbolId) {
        setCanvas(null);
      }
      setRootSymbolId(symbol.id);
      setSelectedNodeId(symbol.id);
      setSelectedEdgeId(null);
      setObservationsSymbol(null);
      setActiveEvidence({
        evidenceId: symbol.declEvidenceId,
        label: `${symbol.path}:${symbol.declRange.startLineNumber}`,
      });
      if (selectedSnapshotId) {
        setActiveAnchor({
          snapshotId: selectedSnapshotId,
          anchorKind: "symbol",
          anchorId: symbol.id,
          evidenceId: symbol.declEvidenceId,
          label: symbol.label,
          path: symbol.path,
          line: symbol.declRange.startLineNumber,
        });
      }
    },
    [rootSymbolId, selectedSnapshotId],
  );

  const handleSelectNode = useCallback(
    (node: GraphNode) => {
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
      setActiveEvidence({
        evidenceId: node.declEvidenceId,
        label: `${node.path}:${node.declRange.startLineNumber}`,
      });
      if (selectedSnapshotId) {
        setActiveAnchor({
          snapshotId: selectedSnapshotId,
          anchorKind: "symbol",
          anchorId: node.id,
          evidenceId: node.declEvidenceId,
          label: node.label,
          path: node.path,
          line: node.declRange.startLineNumber,
        });
      }
    },
    [selectedSnapshotId],
  );

  const handleSelectEdge = useCallback(
    (edge: GraphEdge) => {
      setSelectedEdgeId(edge.id);
      setSelectedNodeId(null);
      setActiveEvidence({
        evidenceId: edge.siteEvidenceId,
        label: `${edge.sitePath}:${edge.siteLine}`,
      });
      if (selectedSnapshotId) {
        setActiveAnchor({
          snapshotId: selectedSnapshotId,
          anchorKind: "site",
          anchorId: edge.id,
          evidenceId: edge.siteEvidenceId,
          label: `${edge.kind} @ ${edge.sitePath}:${edge.siteLine}`,
          path: edge.sitePath,
          line: edge.siteLine,
        });
      }
    },
    [selectedSnapshotId],
  );

  const handleChangeFilters = useCallback((next: GraphFilterState) => {
    expandAbortRef.current?.abort();
    setExpandingNodeId(null);
    setSelectedEdgeId(null);
    setFilters(next);
  }, []);

  const handleToggleIncludeTests = useCallback((next: boolean) => {
    expandAbortRef.current?.abort();
    setExpandingNodeId(null);
    setSelectedEdgeId(null);
    setIncludeTests(next);
  }, []);

  const handleExpandNode = useCallback(
    async (symbolId: string) => {
      if (!selectedSnapshotId || !canvas) return;
      const targetSnapshot = selectedSnapshotId;
      expandAbortRef.current?.abort();
      const controller = new AbortController();
      expandAbortRef.current = controller;
      setExpandingNodeId(symbolId);
      try {
        const expansion = await fetchGraph(
          targetSnapshot,
          {
            root: symbolId,
            direction: filters.direction,
            depth: 1,
            kinds: filters.kinds,
            crossPackage: filters.crossPackage,
            includeTests,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setCanvas((prev) =>
          prev && prev.snapshotId === targetSnapshot
            ? mergeExpansion(prev, expansion, symbolId)
            : prev,
        );
      } catch {
        // Ignore abort errors; keep existing canvas intact on failure.
      } finally {
        if (!controller.signal.aborted) {
          setExpandingNodeId(null);
        }
      }
    },
    [selectedSnapshotId, canvas, filters, includeTests],
  );

  const handleRefocusNode = useCallback(
    (symbolId: string) => {
      const node = canvas?.nodes.find((item) => item.id === symbolId);
      expandAbortRef.current?.abort();
      setExpandingNodeId(null);
      if (symbolId !== rootSymbolId) {
        setCanvas(null);
      }
      setRootSymbolId(symbolId);
      setSelectedNodeId(symbolId);
      setSelectedEdgeId(null);
      setObservationsSymbol(null);
      if (node) {
        setActiveEvidence({
          evidenceId: node.declEvidenceId,
          label: `${node.path}:${node.declRange.startLineNumber}`,
        });
      }
    },
    [canvas, rootSymbolId],
  );

  const handleResetExpansion = useCallback(() => {
    if (!graphQuery.data || !rootSymbolId) return;
    setCanvas(createCanvasFromGraph(graphQuery.data, rootSymbolId));
    setFitViewToken((t) => t + 1);
  }, [graphQuery.data, rootSymbolId]);

  const handleFirstVisibleGraph = useCallback(() => {
    if (clickStartRef.current === null) return;
    const elapsed = Math.round(performance.now() - clickStartRef.current);
    setLastTimings((prev) => (prev.firstGraphMs === null ? { ...prev, firstGraphMs: elapsed } : prev));
  }, []);

  const handleFirstVisibleSource = useCallback(() => {
    if (clickStartRef.current === null) return;
    const elapsed = Math.round(performance.now() - clickStartRef.current);
    setLastTimings((prev) => (prev.firstSourceMs === null ? { ...prev, firstSourceMs: elapsed } : prev));
  }, []);

  // --- Stage 2 Changes Handlers ---
  const handleChangeBase = useCallback(
    (nextBase: string) => {
      if (nextBase === selectedBase) return;
      clearChangesSelection();
      setSelectedBase(nextBase);
    },
    [selectedBase, clearChangesSelection],
  );

  const handleChangeHead = useCallback(
    (nextHead: string) => {
      if (nextHead === selectedHead) return;
      clearChangesSelection();
      setSelectedHead(nextHead);
    },
    [selectedHead, clearChangesSelection],
  );

  const handleSwapPair = useCallback(() => {
    if (!selectedBase || !selectedHead) return;
    clearChangesSelection();
    setSelectedBase(selectedHead);
    setSelectedHead(selectedBase);
  }, [selectedBase, selectedHead, clearChangesSelection]);

  const handleSwitchToLatestComparison = useCallback(() => {
    if (!pendingComparisonPair) return;
    clearChangesSelection();
    setSelectedBase(pendingComparisonPair.base);
    setSelectedHead(pendingComparisonPair.head);
    setPendingComparisonPair(null);
  }, [pendingComparisonPair, clearChangesSelection]);

  const handleChangesTriggerRefresh = useCallback(() => {
    const started = handleRetryImport();
    if (!started) {
      const input = document.querySelector<HTMLInputElement>('[data-testid="import-path-input"]');
      input?.focus();
    }
  }, [handleRetryImport]);

  const handleSelectFileChange = useCallback((row: FileChangeRow) => {
    setSelectedChangeId(row.changeId);
    setSelectedChangeLabel(row.new?.path ?? row.old?.path ?? row.changeId);
    setImpactChangeId(null);
    setImpactPairOverride(null);
    setSelectedSiteId(null);
    setSelectedImpactNodeId(null);
    setSelectedImpactEdgeId(null);
    setNonImpactableNotice("文件清单条目不展开反向调用影响图；如需追踪符号或调用点，请切换到「符号」或「边」标签。");
    setDiffTarget(diffTargetFromFile(row));
  }, []);

  const handleSelectSymbolChange = useCallback((row: SymbolChangeRow) => {
    const primary = row.new ?? row.old;
    setSelectedChangeId(row.changeId);
    setSelectedChangeLabel(primary?.label ?? row.changeId);
    setImpactPairOverride(null);
    setSelectedSiteId(null);
    setSelectedImpactNodeId(null);
    setSelectedImpactEdgeId(null);
    setDiffTarget(diffTargetFromSymbol(row));
    if (isImpactableSymbol(row)) {
      setNonImpactableNotice(null);
      setImpactChangeId(row.changeId);
    } else {
      setImpactChangeId(null);
      setNonImpactableNotice(nonImpactableSymbolReason(row));
    }
  }, []);

  const handleSelectAmbiguousCandidate = useCallback(
    (candidate: SymbolRef, parentRow: SymbolChangeRow) => {
      if (!selectedBase) return;
      setSelectedChangeId(parentRow.changeId);
      setSelectedChangeLabel(candidate.label);
      setImpactChangeId(null);
      setImpactPairOverride(null);
      setSelectedSiteId(null);
      setSelectedImpactNodeId(null);
      setSelectedImpactEdgeId(null);
      setNonImpactableNotice(nonImpactableSymbolReason(parentRow));
      setDiffTarget(diffTargetFromCandidate(candidate, selectedBase));
    },
    [selectedBase],
  );

  const handleSelectEdgeChange = useCallback((row: EdgeChangeRow) => {
    const endpoints = row.new ?? row.old;
    setSelectedChangeId(row.changeId);
    setSelectedChangeLabel(
      endpoints ? `${endpoints.source.label} → ${endpoints.target.label}` : row.changeId,
    );
    setImpactPairOverride(null);
    setSelectedSiteId(null);
    setSelectedImpactNodeId(null);
    setSelectedImpactEdgeId(null);
    setDiffTarget(diffTargetFromEdge(row));
    if (isImpactableEdge(row)) {
      setNonImpactableNotice(null);
      setImpactChangeId(row.changeId);
    } else {
      setImpactChangeId(null);
      setNonImpactableNotice(nonImpactableEdgeReason(row));
    }
  }, []);

  const handleSelectEdgeSite = useCallback((site: SiteChangeRow, parentEdge: EdgeChangeRow) => {
    const endpoints = parentEdge.new ?? parentEdge.old;
    const title = endpoints
      ? `${endpoints.source.label} → ${endpoints.target.label}`
      : `${parentEdge.kind} (${parentEdge.change})`;
    setSelectedChangeId(parentEdge.changeId);
    setSelectedChangeLabel(title);
    setImpactPairOverride(null);
    setSelectedSiteId(site.id);
    setSelectedImpactNodeId(null);
    setSelectedImpactEdgeId(null);
    setDiffTarget(diffTargetFromSite(site, title));
    if (isImpactableEdge(parentEdge)) {
      setNonImpactableNotice(null);
      setImpactChangeId(parentEdge.changeId);
    } else {
      setImpactChangeId(null);
      setNonImpactableNotice(nonImpactableEdgeReason(parentEdge));
    }
  }, []);

  const handleSelectObservationChange = useCallback((row: ObservationChangeRow) => {
    setSelectedChangeId(row.changeId);
    setSelectedChangeLabel(row.new?.site.path ?? row.old?.site.path ?? row.changeId);
    setImpactChangeId(null);
    setImpactPairOverride(null);
    setSelectedSiteId(null);
    setSelectedImpactNodeId(null);
    setSelectedImpactEdgeId(null);
    setNonImpactableNotice("解析观察条目仅记录站点解析变化，不展开反向调用影响图。");
    setDiffTarget(diffTargetFromObservation(row));
  }, []);

  // --- Stage 3A Knowledge Handlers ---
  const handleSaveSessionPath = useCallback((repoId: string, absPath: string) => {
    saveSessionRepoPath(repoId, absPath);
    setSessionPathTick((t) => t + 1);
  }, []);

  const handleOpenKnowledgeEvidenceRef = useCallback(
    (ref: KnowledgeEvidenceRef, claimText: string) => {
      if (mode === "explore") {
        if (ref.snapshotId !== selectedSnapshotId) {
          setSelectedSnapshotId(ref.snapshotId);
        }
        setSelectedEdgeId(null);
        setActiveEvidence({
          evidenceId: ref.evidenceId,
          label: `${ref.path}:${ref.range.startLineNumber}`,
        });
      } else {
        const isBaseSide = ref.snapshotId === selectedBase && ref.snapshotId !== selectedHead;
        const sideTarget = {
          snapshotId: ref.snapshotId,
          evidenceId: ref.evidenceId,
          path: ref.path,
          range: ref.range,
          label: `${claimText} (${ref.path}:${ref.range.startLineNumber})`,
        };
        setDiffTarget({
          kind: "evidence",
          title: claimText,
          subtitle: `${ref.anchorKind} · ${ref.path}:${ref.range.startLineNumber}`,
          old: isBaseSide ? sideTarget : null,
          new: isBaseSide ? null : sideTarget,
        });
      }
    },
    [mode, selectedSnapshotId, selectedBase, selectedHead],
  );

  const handleInspectRecallReason = useCallback(
    (reason: RecallReason, item: RecallItem) => {
      if (mode === "explore") {
        const ref = reason.new ?? reason.old;
        if (ref) {
          if (ref.snapshotId !== selectedSnapshotId) {
            setSelectedSnapshotId(ref.snapshotId);
          }
          setSelectedEdgeId(null);
          setActiveEvidence({
            evidenceId: ref.evidenceId,
            label: `${ref.path}:${ref.range.startLineNumber}`,
          });
        }
        return;
      }

      // Always route Diff and Impact using reason.base / reason.head (never stale toolbar base!).
      setSelectedSiteId(null);
      setSelectedImpactNodeId(null);
      setSelectedImpactEdgeId(null);
      setDiffTarget(diffTargetFromRecallReason(reason, item.text));
      const jump = impactJumpFromRecallReason(reason);
      if (jump) {
        setImpactPairOverride({ base: jump.base, head: jump.head });
        setImpactChangeId(jump.changeId);
        setNonImpactableNotice(null);
      } else {
        setImpactPairOverride(null);
        setImpactChangeId(null);
        setNonImpactableNotice(
          reason.missingReason
            ? `该召回理由无可用影响图（${reason.missingReason}），已在右侧展示对应版本证据。`
            : "该召回理由仅关联源码证据或文件定位，不展开反向调用影响图。",
        );
      }
    },
    [mode, selectedSnapshotId],
  );

  const handleInspectSymbolObservations = useCallback((symbolChangeId: string) => {
    setObservationSymbolFilter(symbolChangeId);
    setChangesTab("observations");
  }, []);

  const handleSelectImpactNode = useCallback((node: ImpactNode) => {
    setSelectedImpactNodeId(node.id);
    setSelectedImpactEdgeId(null);
    setDiffTarget(diffTargetFromImpactNode(node));
  }, []);

  const handleSelectImpactEdge = useCallback(
    (edge: ImpactEdge, sourceLabel: string, targetLabel: string) => {
      setSelectedImpactEdgeId(edge.id);
      setSelectedImpactNodeId(null);
      setDiffTarget(diffTargetFromImpactEdge(edge, sourceLabel, targetLabel));
    },
    [],
  );

  const handleInspectSemanticCitation = useCallback(
    (citation: SemanticCitation) => {
      if (mode === "explore") {
        const ref = citation.new ?? citation.old;
        if (ref) {
          if (ref.snapshotId !== selectedSnapshotId) {
            setSelectedSnapshotId(ref.snapshotId);
          }
          setSelectedEdgeId(null);
          setActiveEvidence({
            evidenceId: ref.evidenceId,
            label: `${ref.path}:${(ref.excerptRange ?? ref.range).startLineNumber}`,
            highlightRange: ref.excerptRange,
          });
        }
        return;
      }

      setSelectedSiteId(null);
      setSelectedImpactNodeId(null);
      setSelectedImpactEdgeId(null);
      setDiffTarget(diffTargetFromSemanticCitation(citation));
      const jump = impactJumpFromSemanticCitation(citation);
      if (jump) {
        setImpactPairOverride({ base: jump.base, head: jump.head });
        setImpactChangeId(jump.changeId);
        setNonImpactableNotice(null);
      } else {
        setImpactPairOverride(null);
        setImpactChangeId(null);
        setNonImpactableNotice("该语义引用仅关联源码片段证据，不展开反向调用影响图。");
      }
    },
    [mode, selectedSnapshotId],
  );

  // --- Stage 3C Investigation Entry & Adoption Handlers ---
  const handleInvestigateExploreSymbol = useCallback(
    (symbol: GraphNode | SymbolItem) => {
      if (!selectedRepoId || !selectedSnapshotId) return;
      clearSavedInvestigationRun();
      setInvestigationTarget({
        mode: "explore",
        label: symbol.label,
        subtitle: `${symbol.path}:${symbol.declRange.startLineNumber}`,
        defaultQuestion: buildDefaultInvestigationQuestion("explore"),
        modeSubject: {
          snapshotId: selectedSnapshotId,
          symbolId: symbol.id,
        },
        targetKey: `${selectedRepoId}:explore:${selectedSnapshotId}:${symbol.id}`,
      });
      setSideSlotTab("investigation");
      setSideSlotOpen(true);
    },
    [selectedRepoId, selectedSnapshotId, clearSavedInvestigationRun],
  );

  const launchChangesInvestigation = useCallback(
    (changeId: string, label: string) => {
      if (!selectedRepoId || !selectedBase || !selectedHead) return;
      clearSavedInvestigationRun();
      setInvestigationTarget({
        mode: "explain_changes",
        label,
        subtitle: `${selectedBase.slice(0, 8)} → ${selectedHead.slice(0, 8)}`,
        defaultQuestion: buildDefaultInvestigationQuestion("explain_changes"),
        modeSubject: {
          base: selectedBase,
          head: selectedHead,
          changeId,
        },
        targetKey: `${selectedRepoId}:changes:${selectedBase}:${selectedHead}:${changeId}`,
      });
      setSideSlotTab("investigation");
      setSideSlotOpen(true);
    },
    [selectedRepoId, selectedBase, selectedHead, clearSavedInvestigationRun],
  );

  const handleInvestigateSelectedChange = useCallback(() => {
    if (!selectedChangeId) return;
    launchChangesInvestigation(selectedChangeId, selectedChangeLabel ?? selectedChangeId);
  }, [selectedChangeId, selectedChangeLabel, launchChangesInvestigation]);

  const handleInvestigateSymbolChange = useCallback(
    (row: SymbolChangeRow) => {
      handleSelectSymbolChange(row);
      const primary = row.new ?? row.old;
      launchChangesInvestigation(row.changeId, primary?.label ?? row.changeId);
    },
    [handleSelectSymbolChange, launchChangesInvestigation],
  );

  const handleInvestigateEdgeChange = useCallback(
    (row: EdgeChangeRow) => {
      handleSelectEdgeChange(row);
      const endpoints = row.new ?? row.old;
      const label = endpoints
        ? `${endpoints.source.label} → ${endpoints.target.label}`
        : row.changeId;
      launchChangesInvestigation(row.changeId, label);
    },
    [handleSelectEdgeChange, launchChangesInvestigation],
  );

  const handleInvestigateRecallItem = useCallback(
    (item: RecallItem, headSnapshotId: string) => {
      if (!selectedRepoId) return;
      clearSavedInvestigationRun();
      const shortText = item.text.length > 64 ? `${item.text.slice(0, 64)}…` : item.text;
      setInvestigationTarget({
        mode: "review_knowledge",
        label: shortText,
        subtitle: `${item.baselineSnapshotId.slice(0, 8)} → ${headSnapshotId.slice(0, 8)}`,
        defaultQuestion: buildDefaultInvestigationQuestion("review_knowledge"),
        modeSubject: {
          base: item.baselineSnapshotId,
          head: headSnapshotId,
          unitId: item.unitId,
          claimId: item.claimId,
          claimVersionId: item.claimVersionId,
          displayDigest: item.displayDigest,
        },
        targetKey: `${selectedRepoId}:review:${item.baselineSnapshotId}:${headSnapshotId}:${item.claimId}:${item.claimVersionId}:${item.displayDigest}`,
      });
      setSideSlotTab("investigation");
      setSideSlotOpen(true);
    },
    [selectedRepoId, clearSavedInvestigationRun],
  );

  const handleInspectInvestigationEvidence = useCallback(
    (citation: InvestigationCitation, clickedSide: InvestigationSide | null) => {
      if (mode === "explore") {
        const ref = pickSingleSideInvestigationRef(citation, clickedSide);
        if (ref) {
          if (ref.snapshotId !== selectedSnapshotId) {
            setSelectedSnapshotId(ref.snapshotId);
          }
          setSelectedEdgeId(null);
          setActiveEvidence({
            evidenceId: ref.evidenceId,
            label: `${ref.path}:${(ref.excerptRange ?? ref.range).startLineNumber}`,
            highlightRange: ref.excerptRange,
          });
        }
        return;
      }

      setSelectedSiteId(null);
      setSelectedImpactNodeId(null);
      setSelectedImpactEdgeId(null);
      setDiffTarget(diffTargetFromInvestigationCitation(citation, clickedSide));
      const jump = impactJumpFromInvestigationCitation(citation);
      if (jump) {
        setImpactPairOverride({ base: jump.base, head: jump.head });
        setImpactChangeId(jump.changeId);
        setNonImpactableNotice(null);
      } else {
        setImpactPairOverride(null);
        setImpactChangeId(null);
        setNonImpactableNotice("该调查证据仅关联源码定位，不展开反向调用影响图。");
      }
    },
    [mode, selectedSnapshotId],
  );

  const handleAdoptCandidate = useCallback((draft: InvestigationAdoptedDraft) => {
    setExternalCandidateDraft(draft);
    setSideSlotTab("knowledge");
    setSideSlotOpen(true);
  }, []);

  const handleRetrySummary = useCallback(() => {
    void comparisonSummaryQuery.refetch();
    if (comparisonImpactQuery.isError && isResourceBusyError(comparisonImpactQuery.error)) {
      void comparisonImpactQuery.refetch();
    }
  }, [comparisonSummaryQuery, comparisonImpactQuery]);

  const handleRetryImpact = useCallback(() => {
    void comparisonImpactQuery.refetch();
  }, [comparisonImpactQuery]);

  const handleRetryComparisonFromList = useCallback(() => {
    if (comparisonSummaryQuery.isError && isResourceBusyError(comparisonSummaryQuery.error)) {
      void comparisonSummaryQuery.refetch();
    }
    if (comparisonImpactQuery.isError && isResourceBusyError(comparisonImpactQuery.error)) {
      void comparisonImpactQuery.refetch();
    }
  }, [comparisonSummaryQuery, comparisonImpactQuery]);

  // Re-evaluate session path when repo or tick changes.
  void sessionPathTick;
  const sessionPathForRepo = readSessionRepoPath(selectedRepoId);

  const activeImpact =
    comparisonImpactQuery.data &&
    comparisonImpactQuery.data.base === effectiveImpactBase &&
    comparisonImpactQuery.data.head === effectiveImpactHead &&
    !nonImpactableNotice
      ? comparisonImpactQuery.data
      : null;

  const activeSummary =
    comparisonSummaryQuery.data &&
    comparisonSummaryQuery.data.base === selectedBase &&
    comparisonSummaryQuery.data.head === selectedHead
      ? comparisonSummaryQuery.data
      : null;

  const impactGraphKey =
    selectedRepoId && effectiveImpactBase && effectiveImpactHead && impactChangeId
      ? `${selectedRepoId}:${effectiveImpactBase}:${effectiveImpactHead}:${impactChangeId}:${impactDepth}`
      : "";

  return (
    <div
      data-testid="workbench-root"
      data-mode={mode}
      data-theme={stageTheme}
      data-first-graph-ms={lastTimings.firstGraphMs ?? ""}
      data-first-source-ms={lastTimings.firstSourceMs ?? ""}
      className="flex min-h-screen w-screen flex-col overflow-y-auto lg:h-screen lg:overflow-hidden bg-stage text-ink"
    >
      {/* Top Bar */}
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface px-4 py-1.5 lg:py-0">
        <div className="flex flex-wrap items-center gap-3 lg:gap-4">
          <div className="flex items-center gap-2">
            <span
              className="h-2 w-2 rounded-full bg-accent"
              aria-hidden="true"
            />
            <span className="font-mono text-[13px] font-semibold tracking-tight text-ink">
              CodeMentor
            </span>
            <span className="hidden md:inline text-[11px] text-faint">
              Code Comprehension
            </span>
          </div>

          {/* Mode Toggle with spring sliding indicator */}
          <nav
            aria-label="工作台视图模式"
            className="relative grid grid-cols-2 rounded-lg border border-hairline bg-subtle p-0.5 text-xs"
          >
            <span
              aria-hidden="true"
              className="cm-seg-indicator cm-shadow-control pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%-2px)] rounded-md bg-surface"
              style={{ transform: mode === "changes" ? "translateX(100%)" : "translateX(0%)" }}
            />
            <button
              type="button"
              data-testid="mode-explore-btn"
              aria-pressed={mode === "explore"}
              onClick={() => setMode("explore")}
              className={`relative z-10 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-0.5 font-medium transition-colors duration-150 ${
                mode === "explore" ? "text-ink" : "text-muted hover:text-ink"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full transition-opacity duration-150 ${
                  mode === "explore" ? "opacity-100" : "opacity-0"
                }`}
                style={{ background: "linear-gradient(135deg, var(--accent-ice), var(--accent-cobalt))" }}
              />
              Explore
            </button>
            <button
              type="button"
              data-testid="mode-changes-btn"
              aria-pressed={mode === "changes"}
              onClick={() => setMode("changes")}
              className={`relative z-10 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-0.5 font-medium transition-colors duration-150 ${
                mode === "changes" ? "text-ink" : "text-muted hover:text-ink"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full transition-opacity duration-150 ${
                  mode === "changes" ? "opacity-100" : "opacity-0"
                }`}
                style={{ background: "linear-gradient(135deg, var(--accent-ice), var(--accent-cobalt))" }}
              />
              Changes
            </button>
          </nav>

          <button
            type="button"
            data-testid="toggle-knowledge-drawer-btn"
            aria-expanded={sideSlotOpen && sideSlotTab === "knowledge"}
            onClick={() => {
              if (sideSlotOpen && sideSlotTab === "knowledge") {
                closeSideSlot();
              } else {
                setSideSlotTab("knowledge");
                setSideSlotOpen(true);
              }
            }}
            className={`cm-pressable inline-flex items-center gap-1.5 rounded-md border px-2.5 py-0.5 text-xs font-medium ${
              sideSlotOpen && sideSlotTab === "knowledge"
                ? "border-accent-border bg-accent-tint text-accent"
                : "border-hairline-strong bg-surface text-muted hover:text-ink"
            }`}
          >
            {sideSlotOpen && sideSlotTab === "knowledge" && (
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
            )}
            Knowledge 抽屉
          </button>

          <button
            type="button"
            data-testid="toggle-investigation-btn"
            aria-expanded={sideSlotOpen && sideSlotTab === "investigation"}
            onClick={() => {
              if (sideSlotOpen && sideSlotTab === "investigation") {
                closeSideSlot();
              } else {
                setSideSlotTab("investigation");
                setSideSlotOpen(true);
              }
            }}
            className={`cm-pressable inline-flex items-center gap-1.5 rounded-md border px-2.5 py-0.5 text-xs font-medium ${
              sideSlotOpen && sideSlotTab === "investigation"
                ? "border-accent-border bg-accent-tint text-accent"
                : "border-hairline-strong bg-surface text-muted hover:text-ink"
            }`}
          >
            {sideSlotOpen && sideSlotTab === "investigation" && (
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
            )}
            只读调查
          </button>
        </div>

        <div className="flex items-center gap-3 font-mono text-[11px] cm-tabular text-muted">
          {mode === "explore" && snapshotQuery.data && (
            <>
              <span>commit {snapshotQuery.data.commit.slice(0, 7)}</span>
              <span className="text-faint">·</span>
              <span>snapshot {snapshotQuery.data.snapshotId.slice(0, 8)}</span>
            </>
          )}
          {mode === "changes" && activeSummary && (
            <span>
              {activeSummary.baseCommit.slice(0, 7)} → {activeSummary.headCommit.slice(0, 7)}
            </span>
          )}
          <button
            type="button"
            data-testid="open-ai-settings-btn"
            data-ai-active={aiActive ? "true" : "false"}
            aria-haspopup="dialog"
            aria-expanded={aiSettingsOpen}
            onClick={handleOpenAiSettings}
            className={`cm-pressable inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-sans text-[11px] font-medium ${
              aiSettingsOpen
                ? "border-accent-border bg-accent-tint text-accent"
                : "border-hairline-strong bg-stage text-muted hover:text-ink"
            }`}
          >
            <span
              aria-hidden="true"
              data-testid="ai-settings-status-dot"
              className={`h-2 w-2 rounded-full ${aiActive ? "bg-ok" : "bg-faint"}`}
            />
            <span>AI 配置</span>
          </button>
          <button
            type="button"
            data-testid="theme-toggle-btn"
            aria-label={stageTheme === "light" ? "切换至深黑舞台" : "切换至冷白舞台"}
            title={stageTheme === "light" ? "切换至深黑舞台 (#050608)" : "切换至冷白舞台 (#F8F9FB)"}
            onClick={toggleStageTheme}
            className="cm-pressable inline-flex items-center gap-1.5 rounded-md border border-hairline-strong bg-stage px-2 py-0.5 font-sans text-[11px] font-medium text-muted hover:text-ink"
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full border ${
                stageTheme === "light"
                  ? "border-hairline-strong bg-surface"
                  : "border-accent-border bg-accent-ice"
              }`}
            />
            <span>{stageTheme === "light" ? "冷白" : "深黑"}</span>
          </button>
        </div>
      </header>

      {/* Expandable Coverage & Diagnostics Drawer */}
      <CoverageDrawer
        snapshot={snapshotQuery.data}
        open={coverageOpen}
        onClose={() => setCoverageOpen(false)}
      />

      {/* Explicit AI Settings Dialog */}
      <AiSettingsDialog
        open={aiSettingsOpen}
        onClose={() => setAiSettingsOpen(false)}
      />

      {/* Main Workbench Body + Shared Side Slot (Source/Diff stays visible; stacked on narrow screens) */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row lg:overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:min-w-[520px] lg:overflow-hidden">
          {mode === "explore" ? (
            <main className="flex min-h-0 flex-1 flex-col lg:flex-row">
              {/* Left Pane: Repo Import + Symbol Search */}
              <aside
                ref={exploreLeftRef}
                data-testid="explore-left-pane"
                style={{ "--pane-w": `${layoutSizes.exploreLeft}px` } as CSSProperties}
                className={
                  exploreSourceExpanded
                    ? "hidden"
                    : "flex min-h-0 w-full flex-col border-b border-hairline bg-stage lg:w-auto lg:min-w-[210px] lg:grow-0 lg:shrink lg:basis-[var(--pane-w)] lg:border-b-0"
                }
              >
                <RepoPanel
                  repos={reposQuery.data?.items ?? []}
                  reposLoading={reposQuery.isLoading}
                  reposError={reposQuery.error}
                  selectedRepoId={selectedRepoId}
                  selectedSnapshotId={selectedSnapshotId}
                  repoStatus={repoStatusQuery.data}
                  activeImport={importRunQuery.data}
                  activeRunId={activeRunId}
                  pollDisconnected={Boolean(activeRunId && importRunQuery.isError)}
                  submitError={submitError}
                  isSubmitting={isSubmitting}
                  takeoverNotice={takeoverNotice}
                  pendingNewSnapshotId={pendingNewSnapshotId}
                  sessionPathForRepo={sessionPathForRepo}
                  onSelectRepo={handleSelectRepo}
                  onSubmitImport={handleSubmitImport}
                  onRetryImport={handleRetryImport}
                  onSwitchToNewSnapshot={handleSwitchToNewSnapshot}
                  onToggleCoverage={() => setCoverageOpen((prev) => !prev)}
                  coverageOpen={coverageOpen}
                />
                <SymbolPanel
                  snapshotId={selectedSnapshotId}
                  packages={snapshotQuery.data?.packages ?? []}
                  selectedSymbolId={rootSymbolId}
                  includeTests={includeTests}
                  onToggleIncludeTests={handleToggleIncludeTests}
                  onSelectSymbol={handleSelectSymbol}
                />
              </aside>

              {!exploreSourceExpanded && (
                <SplitHandle
                  testId="explore-left-resizer"
                  ariaLabel="拖动调整左侧导航栏宽度"
                  value={layoutSizes.exploreLeft}
                  min={LAYOUT_BOUNDS.exploreLeft.min}
                  max={LAYOUT_BOUNDS.exploreLeft.max}
                  direction={1}
                  measureStart={() => exploreLeftRef.current?.getBoundingClientRect().width ?? null}
                  onChange={(v) => updateLayoutSize("exploreLeft", v)}
                  onReset={() => resetLayoutSize("exploreLeft")}
                />
              )}

              {/* Center Pane: Focused Call Graph + Optional Observations Drawer */}
              <div
                className={
                  exploreSourceExpanded
                    ? "hidden"
                    : "flex min-h-0 min-w-0 flex-1 flex-col border-b border-hairline bg-stage lg:min-w-[240px] lg:basis-[240px] lg:grow lg:shrink-0 lg:border-b-0"
                }
              >
                <GraphCanvas
                  snapshotId={selectedSnapshotId}
                  canvas={canvas}
                  loading={graphQuery.isLoading}
                  error={graphQuery.error}
                  filters={filters}
                  selectedNodeId={selectedNodeId}
                  selectedEdgeId={selectedEdgeId}
                  expandingNodeId={expandingNodeId}
                  fitViewToken={fitViewToken}
                  onChangeFilters={handleChangeFilters}
                  onSelectNode={handleSelectNode}
                  onSelectEdge={handleSelectEdge}
                  onExpandNode={handleExpandNode}
                  onRefocusNode={handleRefocusNode}
                  onResetExpansion={handleResetExpansion}
                  onOpenObservations={(symbol) => setObservationsSymbol(symbol)}
                  onInvestigateSymbol={handleInvestigateExploreSymbol}
                  onFirstVisibleGraph={handleFirstVisibleGraph}
                />
                <ObservationsPanel
                  snapshotId={selectedSnapshotId}
                  symbol={observationsSymbol}
                  open={Boolean(observationsSymbol)}
                  selectedEvidenceId={activeEvidence.evidenceId}
                  onClose={() => setObservationsSymbol(null)}
                  onOpenEvidence={(evidenceId, label) => {
                    setSelectedEdgeId(null);
                    setActiveEvidence({ evidenceId, label });
                  }}
                  onRefocusSymbol={handleSelectSymbol}
                />
              </div>

              {!exploreSourceExpanded && (
                <SplitHandle
                  testId="explore-right-resizer"
                  ariaLabel="拖动调整右侧源码栏宽度"
                  value={layoutSizes.exploreRight}
                  min={LAYOUT_BOUNDS.exploreRight.min}
                  max={LAYOUT_BOUNDS.exploreRight.max}
                  direction={-1}
                  measureStart={() => exploreRightRef.current?.getBoundingClientRect().width ?? null}
                  onChange={(v) => updateLayoutSize("exploreRight", v)}
                  onReset={() => resetLayoutSize("exploreRight")}
                />
              )}

              {/* Right Pane: Keyboard Callsite List + Read-only Monaco Evidence Viewer */}
              <aside
                ref={exploreRightRef}
                data-testid="explore-right-pane"
                style={
                  exploreSourceExpanded
                    ? undefined
                    : ({ "--pane-w": `${layoutSizes.exploreRight}px` } as CSSProperties)
                }
                className={
                  exploreSourceExpanded
                    ? "flex min-h-0 min-w-0 flex-1 w-full flex-col bg-surface"
                    : "flex min-h-0 w-full flex-col bg-surface lg:w-auto lg:min-w-[260px] lg:grow-0 lg:shrink lg:basis-[var(--pane-w)]"
                }
              >
                <CallsiteList
                  nodes={canvas?.nodes ?? []}
                  edges={canvas?.edges ?? []}
                  selectedEdgeId={selectedEdgeId}
                  onSelectEdge={handleSelectEdge}
                />
                <SourcePanel
                  snapshotId={selectedSnapshotId}
                  commit={snapshotQuery.data?.commit ?? repoStatusQuery.data?.commit ?? null}
                  evidenceId={activeEvidence.evidenceId}
                  evidenceLabel={activeEvidence.label}
                  highlightRange={activeEvidence.highlightRange ?? null}
                  expanded={exploreSourceExpanded}
                  onToggleExpand={() => setExploreSourceExpanded((prev) => !prev)}
                  onFirstVisibleSource={handleFirstVisibleSource}
                />
              </aside>
            </main>
          ) : (
            <Suspense
              fallback={
                <main className="flex min-h-0 flex-1 items-center justify-center bg-stage text-xs text-muted">
                  正在加载 Changes 视图...
                </main>
              }
            >
              <LazyChangesModePane
                leftWidth={layoutSizes.changesLeft}
                onChangeLeftWidth={(v) => updateLayoutSize("changesLeft", v)}
                onResetLeftWidth={() => resetLayoutSize("changesLeft")}
                escapeBlocked={
                  aiSettingsOpen || coverageOpen || Boolean(observationsSymbol) || sideSlotOpen
                }
                repoPanel={
                  <RepoPanel
                    repos={reposQuery.data?.items ?? []}
                    reposLoading={reposQuery.isLoading}
                    reposError={reposQuery.error}
                    selectedRepoId={selectedRepoId}
                    selectedSnapshotId={selectedSnapshotId}
                    repoStatus={repoStatusQuery.data}
                    activeImport={importRunQuery.data}
                    activeRunId={activeRunId}
                    pollDisconnected={Boolean(activeRunId && importRunQuery.isError)}
                    submitError={submitError}
                    isSubmitting={isSubmitting}
                    takeoverNotice={takeoverNotice}
                    pendingNewSnapshotId={pendingNewSnapshotId}
                    sessionPathForRepo={sessionPathForRepo}
                    onSelectRepo={handleSelectRepo}
                    onSubmitImport={handleSubmitImport}
                    onRetryImport={handleRetryImport}
                    onSwitchToNewSnapshot={handleSwitchToNewSnapshot}
                    onToggleCoverage={() => setCoverageOpen((prev) => !prev)}
                    coverageOpen={coverageOpen}
                  />
                }
                listProps={{
                  repoId: selectedRepoId,
                  base: selectedBase,
                  head: selectedHead,
                  summary: activeSummary?.summary ?? null,
                  packages: comparisonPackages,
                  activeTab: changesTab,
                  onChangeTab: setChangesTab,
                  selectedChangeId,
                  selectedSiteId,
                  observationSymbolFilter,
                  onClearObservationSymbolFilter: () => setObservationSymbolFilter(null),
                  onInspectSymbolObservations: handleInspectSymbolObservations,
                  onSelectFile: handleSelectFileChange,
                  onSelectSymbol: handleSelectSymbolChange,
                  onSelectCandidate: handleSelectAmbiguousCandidate,
                  onSelectEdge: handleSelectEdgeChange,
                  onSelectEdgeSite: handleSelectEdgeSite,
                  onSelectObservation: handleSelectObservationChange,
                  onInvestigateSymbolChange: handleInvestigateSymbolChange,
                  onInvestigateEdgeChange: handleInvestigateEdgeChange,
                  onRetryComparison: handleRetryComparisonFromList,
                }}
                recallProps={{
                  repoId: selectedRepoId,
                  defaultMode: "explicit",
                  allowModeSwitch: true,
                  base: selectedBase,
                  head: selectedHead,
                  unitIdFilter: null,
                  initialStatus: "attention",
                  sessionPathForRepo,
                  onSaveSessionPath: handleSaveSessionPath,
                  onInspectReason: handleInspectRecallReason,
                  onInspectSemanticCitation: handleInspectSemanticCitation,
                  onInvestigateRecallItem: handleInvestigateRecallItem,
                  onOpenEvidenceRef: handleOpenKnowledgeEvidenceRef,
                  onOpenAiSettings: handleOpenAiSettings,
                  onStartEditClaim: (item) => {
                    setExternalEditItem(item);
                    setSideSlotTab("knowledge");
                    setSideSlotOpen(true);
                  },
                }}
                workspaceProps={{
                  repoId: selectedRepoId,
                  history: historyItems,
                  historyLoading: repoHistoryQuery.isLoading,
                  historyHasNextPage: Boolean(repoHistoryQuery.hasNextPage),
                  historyFetchingNextPage: repoHistoryQuery.isFetchingNextPage,
                  onLoadMoreHistory: () => void repoHistoryQuery.fetchNextPage(),
                  base: selectedBase,
                  head: selectedHead,
                  onChangeBase: handleChangeBase,
                  onChangeHead: handleChangeHead,
                  onSwapPair: handleSwapPair,
                  onTriggerRefresh: handleChangesTriggerRefresh,
                  sessionPathForRepo,
                  pendingComparisonPair,
                  onSwitchToLatestComparison: handleSwitchToLatestComparison,
                  summary: activeSummary,
                  summaryLoading: comparisonSummaryQuery.isLoading,
                  summaryError: comparisonSummaryQuery.error,
                  summaryRetrying: comparisonSummaryQuery.isFetching,
                  onRetrySummary: handleRetrySummary,
                  impactGraphKey,
                  impact: activeImpact,
                  impactLoading: comparisonImpactQuery.isLoading,
                  impactError: comparisonImpactQuery.error,
                  impactRetrying: comparisonImpactQuery.isFetching,
                  onRetryImpact: handleRetryImpact,
                  nonImpactableNotice,
                  impactDepth,
                  selectedImpactNodeId,
                  selectedImpactEdgeId,
                  onChangeImpactDepth: setImpactDepth,
                  onSelectImpactNode: handleSelectImpactNode,
                  onSelectImpactEdge: handleSelectImpactEdge,
                  diffTarget,
                  selectedChangeId,
                  onInvestigateSelectedChange: handleInvestigateSelectedChange,
                  impactRatio: layoutSizes.changesImpactPct,
                  onChangeImpactRatio: (v) => updateLayoutSize("changesImpactPct", v),
                  onResetImpactRatio: () => resetLayoutSize("changesImpactPct"),
                }}
              />
            </Suspense>
          )}
        </div>

        {/* Shared Sidebar Slot: switches between Knowledge Editor/Recall and Investigation Panel */}
        {sideSlotOpen && !sideSlotOverlay && (
          <SplitHandle
            testId="side-slot-resizer"
            ariaLabel="拖动调整右侧知识与调查抽屉宽度"
            value={layoutSizes.sideSlot}
            min={LAYOUT_BOUNDS.sideSlot.min}
            max={LAYOUT_BOUNDS.sideSlot.max}
            direction={-1}
            measureStart={() => sideSlotRef.current?.getBoundingClientRect().width ?? null}
            onChange={(v) => updateLayoutSize("sideSlot", v)}
            onReset={() => resetLayoutSize("sideSlot")}
          />
        )}
        {sideSlotOpen && (
          <aside
            ref={sideSlotRef}
            data-testid="workspace-side-slot"
            data-active-tab={sideSlotTab}
            data-layout={sideSlotOverlay ? "overlay" : "docked"}
            aria-label="知识与调查侧栏"
            style={{ "--pane-w": `${layoutSizes.sideSlot}px` } as CSSProperties}
            className={`cm-panel-enter cm-shadow-float relative flex min-h-0 h-[44vh] w-full shrink-0 flex-col border-t border-hairline bg-surface lg:h-auto lg:border-t-0 ${
              sideSlotOverlay
                ? "lg:fixed lg:top-11 lg:right-0 lg:bottom-0 lg:z-30 lg:w-[var(--pane-w)] lg:max-w-[85vw] lg:border-l"
                : "lg:w-auto lg:min-w-[300px] lg:grow-0 lg:shrink lg:basis-[var(--pane-w)]"
            }`}
          >
            {sideSlotOverlay && (
              <SplitHandle
                testId="side-slot-resizer"
                ariaLabel="拖动调整右侧知识与调查抽屉宽度"
                value={layoutSizes.sideSlot}
                min={LAYOUT_BOUNDS.sideSlot.min}
                max={LAYOUT_BOUNDS.sideSlot.max}
                direction={-1}
                overlayEdge
                measureStart={() => sideSlotRef.current?.getBoundingClientRect().width ?? null}
                onChange={(v) => updateLayoutSize("sideSlot", v)}
                onReset={() => resetLayoutSize("sideSlot")}
              />
            )}
            <div className="flex items-center justify-between gap-2 border-b border-hairline bg-stage px-2.5 py-2">
              <div className="relative grid min-w-0 grid-cols-2 rounded-lg border border-hairline bg-subtle p-0.5 text-[11px]">
                <span
                  aria-hidden="true"
                  className="cm-seg-indicator cm-shadow-control pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%-2px)] rounded-md bg-surface"
                  style={{
                    transform: sideSlotTab === "investigation" ? "translateX(100%)" : "translateX(0%)",
                  }}
                />
                <button
                  type="button"
                  data-testid="side-slot-tab-knowledge"
                  aria-pressed={sideSlotTab === "knowledge"}
                  title="Knowledge 基线与审阅"
                  onClick={() => setSideSlotTab("knowledge")}
                  className={`relative z-10 truncate whitespace-nowrap rounded-md px-2 py-0.5 transition-colors duration-150 ${
                    sideSlotTab === "knowledge"
                      ? "font-medium text-ink"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  Knowledge 基线
                </button>
                <button
                  type="button"
                  data-testid="side-slot-tab-investigation"
                  aria-pressed={sideSlotTab === "investigation"}
                  onClick={() => setSideSlotTab("investigation")}
                  className={`relative z-10 truncate whitespace-nowrap rounded-md px-2 py-0.5 transition-colors duration-150 ${
                    sideSlotTab === "investigation"
                      ? "font-medium text-ink"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  只读调查
                </button>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid="toggle-side-slot-overlay-btn"
                  title={sideSlotOverlay ? "切回并排停靠" : "切为浮层抽屉（不挤压代码区）"}
                  onClick={() => setSideSlotOverlay((v) => !v)}
                  className="cm-pressable hidden lg:inline-flex shrink-0 whitespace-nowrap rounded-md border border-hairline-strong bg-surface px-2 py-0.5 text-[10px] text-muted hover:text-ink"
                >
                  {sideSlotOverlay ? "并排" : "浮层"}
                </button>
                <button
                  type="button"
                  data-testid="close-knowledge-drawer-btn"
                  onClick={closeSideSlot}
                  className="cm-pressable shrink-0 whitespace-nowrap rounded-md border border-hairline-strong bg-surface px-2 py-0.5 text-[11px] text-muted hover:text-ink"
                >
                  关闭
                </button>
              </div>
            </div>

            <div className={sideSlotTab === "knowledge" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center p-4 text-xs text-muted">
                    正在加载 Knowledge 抽屉...
                  </div>
                }
              >
                <LazyKnowledgeDrawer
                  open={sideSlotOpen}
                  embedded={true}
                  onClose={closeSideSlot}
                  workbenchMode={mode}
                  repoId={selectedRepoId}
                  snapshotId={selectedSnapshotId}
                  currentSnapshotId={repoStatusQuery.data?.currentSnapshotId ?? null}
                  changesBase={selectedBase}
                  changesHead={selectedHead}
                  activeAnchor={activeAnchor}
                  sessionPathForRepo={sessionPathForRepo}
                  onSaveSessionPath={handleSaveSessionPath}
                  onInspectEvidenceRef={handleOpenKnowledgeEvidenceRef}
                  onInspectRecallReason={handleInspectRecallReason}
                  onInspectSemanticCitation={handleInspectSemanticCitation}
                  onInvestigateRecallItem={handleInvestigateRecallItem}
                  onOpenAiSettings={handleOpenAiSettings}
                  externalEditItem={externalEditItem}
                  onClearExternalEditItem={() => setExternalEditItem(null)}
                  externalCandidateDraft={externalCandidateDraft}
                  onClearExternalCandidateDraft={() => setExternalCandidateDraft(null)}
                />
              </Suspense>
            </div>

            <div className={sideSlotTab === "investigation" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center p-4 text-xs text-muted">
                    正在加载只读调查面板...
                  </div>
                }
              >
                <LazyInvestigationPanel
                  repoId={selectedRepoId}
                  target={investigationTarget}
                  visible={sideSlotTab === "investigation"}
                  initialRunId={
                    restoredInvestigationRun &&
                    restoredInvestigationRun.repoId === selectedRepoId &&
                    restoredInvestigationRun.target.targetKey === investigationTarget?.targetKey
                      ? restoredInvestigationRun.runId
                      : null
                  }
                  onActiveRunChange={(runId) => {
                    if (runId && selectedRepoId && investigationTarget) {
                      saveSessionInvestigationRun({
                        repoId: selectedRepoId,
                        runId,
                        target: investigationTarget,
                      });
                    } else {
                      clearSavedInvestigationRun();
                    }
                  }}
                  onInspectEvidence={handleInspectInvestigationEvidence}
                  onAdoptCandidate={handleAdoptCandidate}
                  onOpenAiSettings={handleOpenAiSettings}
                />
              </Suspense>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
