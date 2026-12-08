import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ApiError,
  fetchAiSettings,
  fetchComparisonEdges,
  fetchComparisonEdgeSites,
  fetchComparisonFiles,
  fetchComparisonImpact,
  fetchComparisonObservations,
  fetchComparisonSummary,
  fetchComparisonSymbols,
  fetchDiagnostics,
  fetchEvidence,
  fetchGraph,
  fetchImportStatus,
  fetchKnowledgeClaimHistory,
  fetchKnowledgeRecall,
  fetchKnowledgeUnitDetails,
  fetchKnowledgeUnits,
  fetchRepoHistory,
  fetchRepos,
  fetchRepoStatus,
  fetchSnapshot,
  fetchSymbolObservations,
  fetchSymbols,
  type GraphQueryParams,
  type SymbolSearchParams,
} from "./client.ts";
import { shouldRetryQueryError } from "./resourceBusy.ts";
import type {
  EdgeChange,
  EdgeKind,
  FileChange,
  ObservationChange,
  RecallFilter,
  SymbolChange,
} from "./types";

export const queryKeys = {
  aiSettings: () => ["aiSettings"] as const,
  repos: () => ["repos"] as const,
  repoStatus: (repoId: string | null) => ["repoStatus", repoId] as const,
  repoHistory: (repoId: string | null) => ["repoHistory", repoId] as const,
  importRun: (runId: string | null) => ["importRun", runId] as const,
  snapshot: (snapshotId: string | null) => ["snapshot", snapshotId] as const,
  diagnostics: (snapshotId: string | null) => ["diagnostics", snapshotId] as const,
  symbols: (snapshotId: string | null, params: Omit<SymbolSearchParams, "cursor" | "limit">) =>
    [
      "symbols",
      snapshotId,
      params.q,
      params.packageId,
      params.kind,
      params.ignoreCase,
      params.includeTests ?? true,
    ] as const,
  graph: (snapshotId: string | null, params: GraphQueryParams | null) =>
    [
      "graph",
      snapshotId,
      params?.root ?? null,
      params?.direction ?? null,
      params?.depth ?? 1,
      params ? [...params.kinds].sort().join(",") : null,
      params?.crossPackage ?? null,
      params?.includeTests ?? true,
    ] as const,
  observations: (snapshotId: string | null, symbolId: string | null, kinds: EdgeKind[]) =>
    ["observations", snapshotId, symbolId, [...kinds].sort().join(",")] as const,
  evidence: (snapshotId: string | null, evidenceId: string | null) =>
    ["evidence", snapshotId, evidenceId] as const,
  comparisonSummary: (repoId: string | null, base: string | null, head: string | null) =>
    ["comparisonSummary", repoId, base, head] as const,
  comparisonFiles: (
    repoId: string | null,
    base: string | null,
    head: string | null,
    change: FileChange | null,
    q: string,
    ignoreCase: boolean,
  ) => ["comparisonFiles", repoId, base, head, change, q, ignoreCase] as const,
  comparisonSymbols: (
    repoId: string | null,
    base: string | null,
    head: string | null,
    change: SymbolChange | null,
    q: string,
    packageId: string | null,
    ignoreCase: boolean,
  ) => ["comparisonSymbols", repoId, base, head, change, q, packageId, ignoreCase] as const,
  comparisonEdges: (
    repoId: string | null,
    base: string | null,
    head: string | null,
    change: EdgeChange | null,
    q: string,
    packageId: string | null,
    ignoreCase: boolean,
  ) => ["comparisonEdges", repoId, base, head, change, q, packageId, ignoreCase] as const,
  comparisonEdgeSites: (
    repoId: string | null,
    base: string | null,
    head: string | null,
    changeId: string | null,
  ) => ["comparisonEdgeSites", repoId, base, head, changeId] as const,
  comparisonObservations: (
    repoId: string | null,
    base: string | null,
    head: string | null,
    symbolChangeId: string | null,
    change: ObservationChange | null,
  ) => ["comparisonObservations", repoId, base, head, symbolChangeId, change] as const,
  comparisonImpact: (
    repoId: string | null,
    base: string | null,
    head: string | null,
    changeId: string | null,
    depth: number,
  ) => ["comparisonImpact", repoId, base, head, changeId, depth] as const,
  knowledgeAll: (repoId: string | null) => ["knowledge", repoId] as const,
  knowledgeUnits: (
    repoId: string | null,
    snapshotId: string | null,
    anchorSymbolId: string | null,
  ) => ["knowledge", repoId, "units", snapshotId, anchorSymbolId] as const,
  knowledgeUnit: (repoId: string | null, unitId: string | null) =>
    ["knowledge", repoId, "unit", unitId] as const,
  knowledgeClaimHistory: (repoId: string | null, claimId: string | null) =>
    ["knowledge", repoId, "claimHistory", claimId] as const,
  knowledgeRecall: (
    repoId: string | null,
    mode: "explicit" | "personal",
    base: string | null,
    head: string | null,
    unitId: string | null,
    status: RecallFilter,
    includeSemantic: boolean,
  ) =>
    ["knowledge", repoId, "recall", mode, base, head, unitId, status, includeSemantic] as const,
};

const noClientErrorRetry = shouldRetryQueryError;

export function useAiSettingsQuery() {
  return useQuery({
    queryKey: queryKeys.aiSettings(),
    queryFn: ({ signal }) => fetchAiSettings(signal),
    staleTime: 10_000,
    retry: noClientErrorRetry,
  });
}

export function useReposQuery() {
  return useQuery({
    queryKey: queryKeys.repos(),
    queryFn: ({ signal }) => fetchRepos(signal),
    staleTime: 10_000,
  });
}

export function useRepoStatusQuery(repoId: string | null) {
  return useQuery({
    queryKey: queryKeys.repoStatus(repoId),
    queryFn: ({ signal }) => fetchRepoStatus(repoId!, signal),
    enabled: Boolean(repoId),
    staleTime: 5_000,
  });
}

export function useRepoHistoryQuery(repoId: string | null) {
  return useInfiniteQuery({
    queryKey: queryKeys.repoHistory(repoId),
    queryFn: ({ pageParam, signal }) =>
      fetchRepoHistory(repoId!, { limit: 50, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(repoId),
    staleTime: 5_000,
  });
}

export function useImportRunQuery(runId: string | null) {
  return useQuery({
    queryKey: queryKeys.importRun(runId),
    queryFn: ({ signal }) => fetchImportStatus(runId!, signal),
    enabled: Boolean(runId),
    refetchInterval: (query) => {
      if (query.state.error instanceof ApiError && query.state.error.status === 404) {
        return false;
      }
      const data = query.state.data;
      if (!data) return 1000;
      return data.state === "running" ? 1000 : false;
    },
    refetchIntervalInBackground: true,
    retry: (failureCount, error) => {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        return false;
      }
      return failureCount < 2;
    },
  });
}

export function useSnapshotQuery(snapshotId: string | null) {
  return useQuery({
    queryKey: queryKeys.snapshot(snapshotId),
    queryFn: ({ signal }) => fetchSnapshot(snapshotId!, signal),
    enabled: Boolean(snapshotId),
    staleTime: Infinity,
  });
}

export function useDiagnosticsQuery(snapshotId: string | null, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.diagnostics(snapshotId),
    queryFn: ({ pageParam, signal }) =>
      fetchDiagnostics(snapshotId!, { limit: 50, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(snapshotId) && enabled,
    staleTime: Infinity,
  });
}

export function useSymbolsQuery(
  snapshotId: string | null,
  params: Omit<SymbolSearchParams, "cursor" | "limit">,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.symbols(snapshotId, params),
    queryFn: ({ pageParam, signal }) =>
      fetchSymbols(snapshotId!, { ...params, limit: 50, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(snapshotId),
    staleTime: 60_000,
  });
}

export function useGraphQuery(snapshotId: string | null, params: GraphQueryParams | null) {
  return useQuery({
    queryKey: queryKeys.graph(snapshotId, params),
    queryFn: ({ signal }) => fetchGraph(snapshotId!, params!, signal),
    enabled: Boolean(snapshotId && params?.root && params.kinds.length > 0),
    staleTime: 60_000,
  });
}

export function useSymbolObservationsQuery(
  snapshotId: string | null,
  symbolId: string | null,
  kinds: EdgeKind[],
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.observations(snapshotId, symbolId, kinds),
    queryFn: ({ pageParam, signal }) =>
      fetchSymbolObservations(snapshotId!, symbolId!, { kinds, limit: 50, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(snapshotId && symbolId && enabled),
    staleTime: 60_000,
  });
}

export function useEvidenceQuery(snapshotId: string | null, evidenceId: string | null) {
  return useQuery({
    queryKey: queryKeys.evidence(snapshotId, evidenceId),
    queryFn: ({ signal }) => fetchEvidence(snapshotId!, evidenceId!, signal),
    enabled: Boolean(snapshotId && evidenceId),
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonSummaryQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.comparisonSummary(repoId, base, head),
    queryFn: ({ signal }) => fetchComparisonSummary(repoId!, base!, head!, signal),
    enabled: Boolean(repoId && base && head) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonFilesQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  params: { change: FileChange | null; q: string; ignoreCase: boolean },
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.comparisonFiles(repoId, base, head, params.change, params.q, params.ignoreCase),
    queryFn: ({ pageParam, signal }) =>
      fetchComparisonFiles(repoId!, base!, head!, { ...params, limit: 50, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(repoId && base && head) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonSymbolsQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  params: { change: SymbolChange | null; q: string; packageId: string | null; ignoreCase: boolean },
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.comparisonSymbols(
      repoId,
      base,
      head,
      params.change,
      params.q,
      params.packageId,
      params.ignoreCase,
    ),
    queryFn: ({ pageParam, signal }) =>
      fetchComparisonSymbols(
        repoId!,
        base!,
        head!,
        { ...params, limit: 50, cursor: pageParam },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(repoId && base && head) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonEdgesQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  params: { change: EdgeChange | null; q: string; packageId: string | null; ignoreCase: boolean },
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.comparisonEdges(
      repoId,
      base,
      head,
      params.change,
      params.q,
      params.packageId,
      params.ignoreCase,
    ),
    queryFn: ({ pageParam, signal }) =>
      fetchComparisonEdges(
        repoId!,
        base!,
        head!,
        { ...params, limit: 50, cursor: pageParam },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(repoId && base && head) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonEdgeSitesQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  changeId: string | null,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.comparisonEdgeSites(repoId, base, head, changeId),
    queryFn: ({ pageParam, signal }) =>
      fetchComparisonEdgeSites(
        repoId!,
        base!,
        head!,
        changeId!,
        { limit: 50, cursor: pageParam },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(repoId && base && head && changeId) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonObservationsQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  params: { symbolChangeId: string | null; change: ObservationChange | null },
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.comparisonObservations(
      repoId,
      base,
      head,
      params.symbolChangeId,
      params.change,
    ),
    queryFn: ({ pageParam, signal }) =>
      fetchComparisonObservations(
        repoId!,
        base!,
        head!,
        { ...params, limit: 50, cursor: pageParam },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(repoId && base && head) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

export function useComparisonImpactQuery(
  repoId: string | null,
  base: string | null,
  head: string | null,
  changeId: string | null,
  depth: number,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.comparisonImpact(repoId, base, head, changeId, depth),
    queryFn: ({ signal }) => fetchComparisonImpact(repoId!, base!, head!, changeId!, depth, signal),
    enabled: Boolean(repoId && base && head && changeId) && enabled,
    staleTime: Infinity,
    retry: noClientErrorRetry,
  });
}

// --- Stage 3A: Knowledge Queries ---

export function useKnowledgeUnitsQuery(
  repoId: string | null,
  params: { snapshotId?: string | null; anchorSymbolId?: string | null },
  enabled: boolean,
) {
  const snapshotId = params.snapshotId ?? null;
  const anchorSymbolId = params.anchorSymbolId ?? null;
  return useQuery({
    queryKey: queryKeys.knowledgeUnits(repoId, snapshotId, anchorSymbolId),
    queryFn: ({ signal }) =>
      fetchKnowledgeUnits(repoId!, { snapshotId, anchorSymbolId }, signal),
    enabled: Boolean(repoId) && enabled,
    staleTime: 10_000,
    retry: noClientErrorRetry,
  });
}

export function useKnowledgeUnitDetailsQuery(
  repoId: string | null,
  unitId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.knowledgeUnit(repoId, unitId),
    queryFn: ({ signal }) => fetchKnowledgeUnitDetails(repoId!, unitId!, signal),
    enabled: Boolean(repoId && unitId) && enabled,
    staleTime: 10_000,
    retry: noClientErrorRetry,
  });
}

export function useKnowledgeClaimHistoryQuery(
  repoId: string | null,
  claimId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.knowledgeClaimHistory(repoId, claimId),
    queryFn: ({ signal }) => fetchKnowledgeClaimHistory(repoId!, claimId!, signal),
    enabled: Boolean(repoId && claimId) && enabled,
    staleTime: 10_000,
    retry: noClientErrorRetry,
  });
}

export function useKnowledgeRecallQuery(
  repoId: string | null,
  params: {
    mode: "explicit" | "personal";
    base: string | null;
    head: string | null;
    unitId: string | null;
    status: RecallFilter;
    includeSemantic?: boolean;
  },
  enabled: boolean,
) {
  const effectiveBase = params.mode === "explicit" ? params.base : null;
  const includeSemantic = Boolean(params.includeSemantic);
  return useQuery({
    queryKey: queryKeys.knowledgeRecall(
      repoId,
      params.mode,
      effectiveBase,
      params.head,
      params.unitId,
      params.status,
      includeSemantic,
    ),
    queryFn: ({ signal }) =>
      fetchKnowledgeRecall(
        repoId!,
        {
          head: params.head!,
          base: effectiveBase,
          unitId: params.unitId,
          status: params.status,
          includeSemantic,
        },
        signal,
      ),
    enabled:
      Boolean(repoId && params.head) &&
      (params.mode === "personal" || Boolean(params.base)) &&
      enabled,
    staleTime: 15_000,
    retry: noClientErrorRetry,
  });
}
