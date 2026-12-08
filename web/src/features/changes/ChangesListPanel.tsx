import { useState, type ReactNode } from "react";
import { isResourceBusyError } from "../../api/resourceBusy";
import {
  useComparisonEdgesQuery,
  useComparisonEdgeSitesQuery,
  useComparisonFilesQuery,
  useComparisonObservationsQuery,
  useComparisonSymbolsQuery,
} from "../../api/queries";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";
import type {
  ComparisonSummaryData,
  EdgeChange,
  EdgeChangeRow,
  FileChange,
  FileChangeRow,
  ObservationChange,
  ObservationChangeRow,
  PackageView,
  SiteChangeRow,
  SymbolChange,
  SymbolChangeRow,
  SymbolRef,
} from "../../api/types";
import { formatChangeBadge, isIndexedFilePath } from "./changesModel";

export type ChangesTab = "symbols" | "edges" | "files" | "observations" | "knowledge";

const FILE_CHANGES: FileChange[] = ["added", "deleted", "modified", "moved", "unknown"];
const SYMBOL_CHANGES: SymbolChange[] = [
  "added",
  "deleted",
  "moved",
  "renamed",
  "contract_changed",
  "body_changed",
  "relations_changed",
  "resolution_only",
  "ambiguous",
  "unknown",
  "unchanged",
];
const EDGE_CHANGES: EdgeChange[] = ["added", "removed", "site_changed", "uncertain", "unchanged"];
const OBSERVATION_CHANGES: ObservationChange[] = ["added", "removed", "changed", "uncertain"];

function badgeTone(change: string): string {
  switch (change) {
    case "added":
      return "border-ok-border bg-ok-tint text-ok";
    case "deleted":
    case "removed":
      return "border-danger-border bg-danger-tint text-danger";
    case "ambiguous":
    case "uncertain":
    case "unknown":
      return "border-warn-border bg-warn-tint text-warn";
    case "contract_changed":
      return "border-accent-border bg-accent-tint text-accent";
    default:
      return "border-hairline-strong bg-surface text-muted";
  }
}

interface EdgeSitesSublistProps {
  repoId: string;
  base: string;
  head: string;
  edgeRow: EdgeChangeRow;
  selectedSiteId: string | null;
  onSelectSite: (site: SiteChangeRow, parentEdge: EdgeChangeRow) => void;
}

function EdgeSitesSublist({
  repoId,
  base,
  head,
  edgeRow,
  selectedSiteId,
  onSelectSite,
}: EdgeSitesSublistProps) {
  const sitesQuery = useComparisonEdgeSitesQuery(repoId, base, head, edgeRow.changeId, true);
  const sites = sitesQuery.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div
      data-testid="edge-sites-sublist"
      data-edge-change-id={edgeRow.changeId}
      className="mt-1.5 ml-2 border-l border-hairline-strong pl-2 space-y-1"
    >
      {sitesQuery.isLoading && <div className="text-[10px] text-muted">加载站点中...</div>}
      {sitesQuery.isError &&
        (isResourceBusyError(sitesQuery.error) ? (
          <ResourceBusyNotice
            compact
            retrying={sitesQuery.isFetching}
            detail={sitesQuery.error.message}
            onRetry={() => void sitesQuery.refetch()}
          />
        ) : (
          <div className="text-[10px] text-danger">
            加载站点失败：{sitesQuery.error.message}
          </div>
        ))}
      {sites.map((site) => {
        const ref = site.newSite ?? site.oldSite;
        const selected = site.id === selectedSiteId;
        return (
          <button
            key={site.id}
            type="button"
            data-testid="edge-site-row"
            data-site-id={site.id}
            data-site-status={site.siteStatus}
            onClick={(e) => {
              e.stopPropagation();
              onSelectSite(site, edgeRow);
            }}
            className={`w-full rounded-md border px-2 py-1 text-left font-mono text-[10px] cm-tabular ${
              selected
                ? "border-accent bg-accent-tint text-ink"
                : "border-hairline bg-surface text-ink hover:border-hairline-strong"
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className={`rounded border px-1 py-0.25 text-[9px] ${badgeTone(site.siteStatus)}`}>
                {formatChangeBadge(site.siteStatus)}
              </span>
              <span className="truncate text-muted">
                {site.oldSite ? `旧 L${site.oldSite.range.startLineNumber}` : "旧 —"}
                {" → "}
                {site.newSite ? `新 L${site.newSite.range.startLineNumber}` : "新 —"}
              </span>
            </div>
            {ref && (
              <div className="mt-0.5 truncate text-muted" title={ref.path}>
                {ref.path}:{ref.range.startLineNumber}
              </div>
            )}
          </button>
        );
      })}
      {sitesQuery.hasNextPage && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void sitesQuery.fetchNextPage();
          }}
          disabled={sitesQuery.isFetchingNextPage}
          className="cm-pressable w-full rounded-md border border-hairline-strong bg-surface py-1 text-[10px] text-accent hover:bg-subtle disabled:opacity-45"
        >
          {sitesQuery.isFetchingNextPage ? "加载中..." : "加载更多站点"}
        </button>
      )}
    </div>
  );
}

export interface ChangesListPanelProps {
  repoId: string | null;
  base: string | null;
  head: string | null;
  summary: ComparisonSummaryData | null;
  packages: PackageView[];
  activeTab: ChangesTab;
  onChangeTab: (tab: ChangesTab) => void;
  selectedChangeId: string | null;
  selectedSiteId: string | null;
  observationSymbolFilter: string | null;
  onClearObservationSymbolFilter: () => void;
  onInspectSymbolObservations: (symbolChangeId: string) => void;
  onSelectFile: (row: FileChangeRow) => void;
  onSelectSymbol: (row: SymbolChangeRow) => void;
  onSelectCandidate: (candidate: SymbolRef, parentRow: SymbolChangeRow) => void;
  onSelectEdge: (row: EdgeChangeRow) => void;
  onSelectEdgeSite: (site: SiteChangeRow, parentEdge: EdgeChangeRow) => void;
  onSelectObservation: (row: ObservationChangeRow) => void;
  onInvestigateSymbolChange?: (row: SymbolChangeRow) => void;
  onInvestigateEdgeChange?: (row: EdgeChangeRow) => void;
  onRetryComparison?: () => void;
  knowledgeContent?: ReactNode;
}

export function ChangesListPanel({
  repoId,
  base,
  head,
  summary,
  packages,
  activeTab,
  onChangeTab,
  selectedChangeId,
  selectedSiteId,
  observationSymbolFilter,
  onClearObservationSymbolFilter,
  onInspectSymbolObservations,
  onSelectFile,
  onSelectSymbol,
  onSelectCandidate,
  onSelectEdge,
  onSelectEdgeSite,
  onSelectObservation,
  onInvestigateSymbolChange,
  onInvestigateEdgeChange,
  onRetryComparison,
  knowledgeContent,
}: ChangesListPanelProps) {
  const [queryText, setQueryText] = useState("");
  const [ignoreCase, setIgnoreCase] = useState(true);
  const [packageId, setPackageId] = useState<string>("");
  const [fileChange, setFileChange] = useState<FileChange | "">("");
  const [symbolChange, setSymbolChange] = useState<SymbolChange | "">("");
  const [edgeChange, setEdgeChange] = useState<EdgeChange | "">("");
  const [obsChange, setObsChange] = useState<ObservationChange | "">("");
  const [expandedEdgeId, setExpandedEdgeId] = useState<string | null>(null);
  const [expandedCandidateRowId, setExpandedCandidateRowId] = useState<string | null>(null);

  const pairReady = Boolean(repoId && base && head);

  const filesQuery = useComparisonFilesQuery(
    repoId,
    base,
    head,
    { change: fileChange || null, q: queryText.trim(), ignoreCase },
    pairReady && activeTab === "files",
  );
  const symbolsQuery = useComparisonSymbolsQuery(
    repoId,
    base,
    head,
    {
      change: symbolChange || null,
      q: queryText.trim(),
      packageId: packageId || null,
      ignoreCase,
    },
    pairReady && activeTab === "symbols",
  );
  const edgesQuery = useComparisonEdgesQuery(
    repoId,
    base,
    head,
    {
      change: edgeChange || null,
      q: queryText.trim(),
      packageId: packageId || null,
      ignoreCase,
    },
    pairReady && activeTab === "edges",
  );
  const observationsQuery = useComparisonObservationsQuery(
    repoId,
    base,
    head,
    {
      symbolChangeId: observationSymbolFilter,
      change: obsChange || null,
    },
    pairReady && activeTab === "observations",
  );

  const fileRows = filesQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const symbolRows = symbolsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const edgeRows = edgesQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const observationRows = observationsQuery.data?.pages.flatMap((page) => page.items) ?? [];

  const tabs: Array<{ id: ChangesTab; label: string; count: number | null }> = [
    { id: "symbols", label: "符号", count: summary?.symbols.total ?? null },
    { id: "edges", label: "边", count: summary?.edges.total ?? null },
    { id: "files", label: "文件", count: summary?.files.total ?? null },
    { id: "observations", label: "观察", count: summary?.observations.total ?? null },
    { id: "knowledge", label: "知识", count: null },
  ];

  return (
    <section
      data-testid="changes-list-panel"
      className="flex min-h-0 flex-1 flex-col bg-stage"
    >
      {/* Tabs */}
      <div className="grid grid-cols-5 border-b border-hairline bg-surface text-[11px]">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`changes-tab-${tab.id}`}
              onClick={() => onChangeTab(tab.id)}
              className={`border-b-2 px-0.5 py-2 font-medium truncate ${
                active
                  ? "border-accent text-accent"
                  : "border-transparent text-muted hover:text-ink"
              }`}
            >
              <span>{tab.label}</span>
              {tab.count !== null && (
                <span className="ml-0.5 font-mono text-[9.5px] cm-tabular text-faint">{tab.count}</span>
              )}
            </button>
          );
        })}
      </div>

      {activeTab === "knowledge" ? (
        <div className="flex min-h-0 flex-1 flex-col">{knowledgeContent}</div>
      ) : (
        <>
          {/* Filters */}
          <div className="border-b border-hairline bg-stage p-2.5 space-y-2">
        {activeTab !== "observations" && (
          <div className="flex items-center gap-1.5">
            <input
              type="search"
              data-testid="changes-search-input"
              aria-label="筛选变更名称或路径"
              placeholder={
                activeTab === "files"
                  ? "筛选文件路径..."
                  : activeTab === "edges"
                    ? "筛选源/目标符号名..."
                    : "筛选符号名（如 arrivalTimeLabel）..."
              }
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              className="min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2.5 py-1.5 text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none"
            />
            <label
              className="flex shrink-0 items-center gap-1 rounded-md border border-hairline-strong bg-surface px-2 py-1.5 text-[10px] text-muted cursor-pointer select-none"
              title="忽略大小写"
            >
              <input
                type="checkbox"
                data-testid="changes-ignore-case"
                checked={ignoreCase}
                onChange={(e) => setIgnoreCase(e.target.checked)}
                className="cm-checkbox"
              />
              Aa
            </label>
          </div>
        )}

        <div className="flex flex-wrap gap-1.5">
          {(activeTab === "symbols" || activeTab === "edges") && (
            <select
              data-testid="changes-package-filter"
              aria-label="按包筛选"
              value={packageId}
              onChange={(e) => setPackageId(e.target.value)}
              className="cm-select min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none"
            >
              <option value="">全部包</option>
              {packages.map((pkg) => (
                <option key={pkg.packageId} value={pkg.packageId}>
                  {pkg.packageId}
                </option>
              ))}
            </select>
          )}

          {activeTab === "files" && (
            <select
              data-testid="changes-type-filter"
              aria-label="按文件变更筛选"
              value={fileChange}
              onChange={(e) => setFileChange(e.target.value as FileChange | "")}
              className="cm-select min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none"
            >
              <option value="">全部文件变化</option>
              {FILE_CHANGES.map((item) => (
                <option key={item} value={item}>
                  {formatChangeBadge(item)} ({item})
                </option>
              ))}
            </select>
          )}

          {activeTab === "symbols" && (
            <select
              data-testid="changes-type-filter"
              aria-label="按符号变更筛选"
              value={symbolChange}
              onChange={(e) => setSymbolChange(e.target.value as SymbolChange | "")}
              className="cm-select min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none"
            >
              <option value="">默认（排除无变化）</option>
              {SYMBOL_CHANGES.map((item) => (
                <option key={item} value={item}>
                  {formatChangeBadge(item)} ({item})
                </option>
              ))}
            </select>
          )}

          {activeTab === "edges" && (
            <select
              data-testid="changes-type-filter"
              aria-label="按边变更筛选"
              value={edgeChange}
              onChange={(e) => setEdgeChange(e.target.value as EdgeChange | "")}
              className="cm-select min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none"
            >
              <option value="">默认（排除无变化）</option>
              {EDGE_CHANGES.map((item) => (
                <option key={item} value={item}>
                  {formatChangeBadge(item)} ({item})
                </option>
              ))}
            </select>
          )}

          {activeTab === "observations" && (
            <select
              data-testid="changes-type-filter"
              aria-label="按观察变更筛选"
              value={obsChange}
              onChange={(e) => setObsChange(e.target.value as ObservationChange | "")}
              className="cm-select min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none"
            >
              <option value="">全部观察变化</option>
              {OBSERVATION_CHANGES.map((item) => (
                <option key={item} value={item}>
                  {formatChangeBadge(item)} ({item})
                </option>
              ))}
            </select>
          )}
        </div>

        {activeTab === "observations" && observationSymbolFilter && (
          <div
            data-testid="observation-symbol-filter-chip"
            className="flex items-center justify-between gap-2 rounded-md border border-accent-border bg-accent-tint px-2 py-1 text-[10px] text-accent"
          >
            <span className="truncate font-mono cm-tabular">
              限定符号：{observationSymbolFilter.slice(0, 12)}
            </span>
            <button
              type="button"
              onClick={onClearObservationSymbolFilter}
              className="cm-pressable shrink-0 rounded border border-accent-border bg-surface px-1.5 py-0.5 text-[10px] text-accent hover:bg-subtle"
            >
              清除
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Results — flat hairline rows matching SymbolPanel */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!pairReady && (
          <div className="p-4 text-center text-xs text-faint">
            请选择基准（base）与目标（head）版本以查看演进变更。
          </div>
        )}

        {/* FILES TAB */}
        {pairReady && activeTab === "files" && (
          <>
            {filesQuery.isLoading && (
              <div className="p-4 text-center text-xs text-muted">正在计算并加载文件变更...</div>
            )}
            {filesQuery.isError &&
              (isResourceBusyError(filesQuery.error) ? (
                <div className="p-2.5">
                  <ResourceBusyNotice
                    retrying={filesQuery.isFetching}
                    detail={filesQuery.error.message}
                    onRetry={() => {
                      void filesQuery.refetch();
                      onRetryComparison?.();
                    }}
                  />
                </div>
              ) : (
                <div className="p-3 text-xs text-danger">
                  文件变更查询失败：{filesQuery.error.message}
                </div>
              ))}
            {!filesQuery.isLoading && !filesQuery.isError && fileRows.length === 0 && (
              <div data-testid="changes-empty-files" className="p-4 text-center text-xs text-muted space-y-2">
                <p>无匹配的文件变化。</p>
                {(queryText.trim() || fileChange) && (
                  <button
                    type="button"
                    data-testid="changes-clear-filters-btn"
                    onClick={() => {
                      setQueryText("");
                      setFileChange("");
                    }}
                    className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] text-accent hover:bg-subtle"
                  >
                    清空筛选
                  </button>
                )}
              </div>
            )}
            <div className="divide-y divide-hairline">
              {fileRows.map((row) => {
                const displayPath = row.new?.path ?? row.old?.path ?? row.changeId;
                const selected = row.changeId === selectedChangeId;
                const nonIndexed = !isIndexedFilePath(displayPath);
                return (
                  <button
                    key={row.changeId}
                    type="button"
                    data-testid="file-change-row"
                    data-change-id={row.changeId}
                    data-change-type={row.change}
                    data-file-path={displayPath}
                    onClick={() => onSelectFile(row)}
                    className={`w-full px-3 py-2 text-left ${
                      selected ? "bg-accent-tint" : "hover:bg-subtle"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="flex items-center gap-1.5">
                        {selected && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                        )}
                        <span className={`rounded border px-1.5 py-0.25 text-[9px] font-medium ${badgeTone(row.change)}`}>
                          {formatChangeBadge(row.change)}
                        </span>
                      </span>
                      <div className="flex items-center gap-1.5">
                        {row.similarity !== null && (
                          <span className="font-mono text-[10px] cm-tabular text-faint">
                            {row.similarity}%
                          </span>
                        )}
                        {nonIndexed && (
                          <span className="font-mono text-[9px] text-faint">
                            非索引文件
                          </span>
                        )}
                      </div>
                    </div>
                    <div className={`mt-1 truncate font-mono text-[11px] ${selected ? "font-semibold text-accent" : "text-ink"}`} title={displayPath}>
                      {displayPath}
                    </div>
                    {row.change === "moved" && row.old && row.new && (
                      <div className="mt-0.5 truncate font-mono text-[10px] text-muted" title={row.old.path}>
                        ← {row.old.path}
                      </div>
                    )}
                    {row.reason && (
                      <div className="mt-0.5 font-mono text-[10px] text-warn">
                        reason: {row.reason}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
            {filesQuery.hasNextPage && (
              <div className="border-t border-hairline p-2.5">
                <button
                  type="button"
                  data-testid="changes-load-more"
                  onClick={() => void filesQuery.fetchNextPage()}
                  disabled={filesQuery.isFetchingNextPage}
                  className="cm-pressable w-full rounded-md border border-hairline-strong bg-surface py-1.5 text-xs text-accent hover:bg-subtle disabled:opacity-45"
                >
                  {filesQuery.isFetchingNextPage ? "加载中..." : "加载更多文件"}
                </button>
              </div>
            )}
          </>
        )}

        {/* SYMBOLS TAB */}
        {pairReady && activeTab === "symbols" && (
          <>
            {symbolsQuery.isLoading && (
              <div className="p-4 text-center text-xs text-muted">正在计算并加载符号变更...</div>
            )}
            {symbolsQuery.isError &&
              (isResourceBusyError(symbolsQuery.error) ? (
                <div className="p-2.5">
                  <ResourceBusyNotice
                    retrying={symbolsQuery.isFetching}
                    detail={symbolsQuery.error.message}
                    onRetry={() => {
                      void symbolsQuery.refetch();
                      onRetryComparison?.();
                    }}
                  />
                </div>
              ) : (
                <div className="p-3 text-xs text-danger">
                  符号变更查询失败：{symbolsQuery.error.message}
                </div>
              ))}
            {!symbolsQuery.isLoading && !symbolsQuery.isError && symbolRows.length === 0 && (
              <div data-testid="changes-empty-symbols" className="p-4 text-center text-xs text-muted space-y-2">
                <p>无匹配的符号变化。</p>
                {(queryText.trim() || packageId || symbolChange) && (
                  <button
                    type="button"
                    data-testid="changes-clear-filters-btn"
                    onClick={() => {
                      setQueryText("");
                      setPackageId("");
                      setSymbolChange("");
                    }}
                    className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] text-accent hover:bg-subtle"
                  >
                    清空筛选
                  </button>
                )}
              </div>
            )}
            <div className="divide-y divide-hairline">
              {symbolRows.map((row) => {
                const primary = row.new ?? row.old;
                const label = primary?.label ?? row.changeId;
                const selected = row.changeId === selectedChangeId;
                const hasCandidates = row.candidates.length > 0;
                const candidatesOpen = expandedCandidateRowId === row.changeId;
                return (
                  <div
                    key={row.changeId}
                    data-testid="symbol-change-row"
                    data-change-id={row.changeId}
                    data-match-status={row.matchStatus}
                    data-symbol-label={label}
                    data-changes={row.changes.join(",")}
                    className={`group ${selected ? "bg-accent-tint" : "hover:bg-subtle"}`}
                  >
                    <div className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(row)}
                        className="w-full text-left"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            {selected && (
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                                aria-hidden="true"
                              />
                            )}
                            <span
                              className={`truncate font-mono text-xs font-semibold ${
                                selected ? "text-accent" : "text-ink"
                              }`}
                              title={label}
                            >
                              {label}
                            </span>
                          </span>
                          {primary && (
                            <span className="shrink-0 font-mono text-[9px] text-faint">
                              {primary.kind}
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {row.changes.map((tag) => (
                            <span
                              key={tag}
                              className={`rounded border px-1.5 py-0.25 text-[9px] font-medium ${badgeTone(tag)}`}
                            >
                              {formatChangeBadge(tag)}
                            </span>
                          ))}
                          {row.matchRule && (
                            <span className="font-mono text-[9px] text-faint">
                              {row.matchRule}
                            </span>
                          )}
                        </div>

                        {primary && (
                          <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] cm-tabular text-muted">
                            <span className="truncate" title={primary.path}>
                              {primary.path}
                            </span>
                            <span className="shrink-0 text-faint">
                              {row.old ? `L${row.old.range.startLineNumber}` : "—"}
                              {" → "}
                              {row.new ? `L${row.new.range.startLineNumber}` : "—"}
                            </span>
                          </div>
                        )}

                        {row.unknownDimensions.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1 font-mono text-[9px] text-warn">
                            {row.unknownDimensions.map((dim) => (
                              <span key={`${dim.dimension}:${dim.reason}`}>
                                {dim.dimension}:{dim.reason}
                              </span>
                            ))}
                          </div>
                        )}
                      </button>

                      {(hasCandidates || row.changes.includes("resolution_only") || onInvestigateSymbolChange) && (
                        <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {hasCandidates && (
                              <button
                                type="button"
                                data-testid="toggle-candidates-btn"
                                data-change-id={row.changeId}
                                onClick={() =>
                                  setExpandedCandidateRowId(candidatesOpen ? null : row.changeId)
                                }
                                className="cm-pressable rounded-md border border-warn-border bg-warn-tint px-1.5 py-0.5 text-warn hover:bg-surface cm-tabular"
                              >
                                {candidatesOpen
                                  ? `收起候选 (${row.candidates.length})`
                                  : `查看双方候选 (${row.candidates.length})`}
                              </button>
                            )}
                            {row.changes.includes("resolution_only") && (
                              <button
                                type="button"
                                data-testid="jump-symbol-observations-btn"
                                onClick={() => onInspectSymbolObservations(row.changeId)}
                                className="cm-pressable rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 text-ink hover:bg-subtle"
                              >
                                查看观察变化
                              </button>
                            )}
                          </div>
                          {onInvestigateSymbolChange && (
                            <button
                              type="button"
                              data-testid="change-row-investigate-btn"
                              data-change-id={row.changeId}
                              onClick={() => onInvestigateSymbolChange(row)}
                              className={`cm-pressable rounded-md border border-accent-border bg-surface px-1.5 py-0.25 text-accent hover:bg-accent-tint transition-opacity ${
                                selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                              }`}
                            >
                              调查
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {hasCandidates && candidatesOpen && (
                      <div
                        data-testid="ambiguous-candidates-list"
                        data-change-id={row.changeId}
                        className="border-t border-hairline bg-surface px-3 py-2 space-y-1"
                      >
                        <div className="text-[10px] text-warn">
                          歧义原因：{row.reason ?? "multiple_candidates"}（未建立 lineage，可逐一核对）
                        </div>
                        {row.candidates.map((cand) => {
                          const isOld = cand.snapshotId === base;
                          return (
                            <button
                              key={`${cand.snapshotId}:${cand.symbolId}`}
                              type="button"
                              data-testid="ambiguous-candidate-item"
                              onClick={() => onSelectCandidate(cand, row)}
                              className="w-full rounded-md border border-hairline bg-stage px-2 py-1 text-left font-mono text-[10px] cm-tabular text-ink hover:border-warn-border"
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="truncate font-semibold">{cand.label}</span>
                                <span
                                  className={`shrink-0 rounded border px-1 py-0.25 text-[9px] ${
                                    isOld
                                      ? "border-danger-border bg-danger-tint text-danger"
                                      : "border-ok-border bg-ok-tint text-ok"
                                  }`}
                                >
                                  {isOld ? "旧侧候选" : "新侧候选"}
                                </span>
                              </div>
                              <div className="truncate text-muted">
                                {cand.path}:{cand.range.startLineNumber}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {symbolsQuery.hasNextPage && (
              <div className="border-t border-hairline p-2.5">
                <button
                  type="button"
                  data-testid="changes-load-more"
                  onClick={() => void symbolsQuery.fetchNextPage()}
                  disabled={symbolsQuery.isFetchingNextPage}
                  className="cm-pressable w-full rounded-md border border-hairline-strong bg-surface py-1.5 text-xs text-accent hover:bg-subtle disabled:opacity-45"
                >
                  {symbolsQuery.isFetchingNextPage ? "加载中..." : "加载更多符号"}
                </button>
              </div>
            )}
          </>
        )}

        {/* EDGES TAB */}
        {pairReady && activeTab === "edges" && (
          <>
            {edgesQuery.isLoading && (
              <div className="p-4 text-center text-xs text-muted">正在计算并加载边变更...</div>
            )}
            {edgesQuery.isError &&
              (isResourceBusyError(edgesQuery.error) ? (
                <div className="p-2.5">
                  <ResourceBusyNotice
                    retrying={edgesQuery.isFetching}
                    detail={edgesQuery.error.message}
                    onRetry={() => {
                      void edgesQuery.refetch();
                      onRetryComparison?.();
                    }}
                  />
                </div>
              ) : (
                <div className="p-3 text-xs text-danger">
                  边变更查询失败：{edgesQuery.error.message}
                </div>
              ))}
            {!edgesQuery.isLoading && !edgesQuery.isError && edgeRows.length === 0 && (
              <div data-testid="changes-empty-edges" className="p-4 text-center text-xs text-muted space-y-2">
                <p>无匹配的边变化。</p>
                {(queryText.trim() || packageId || edgeChange) && (
                  <button
                    type="button"
                    data-testid="changes-clear-filters-btn"
                    onClick={() => {
                      setQueryText("");
                      setPackageId("");
                      setEdgeChange("");
                    }}
                    className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] text-accent hover:bg-subtle"
                  >
                    清空筛选
                  </button>
                )}
              </div>
            )}
            <div className="divide-y divide-hairline">
              {edgeRows.map((row) => {
                const endpoints = row.new ?? row.old;
                const sourceLabel = endpoints?.source.label ?? "?";
                const targetLabel = endpoints?.target.label ?? "?";
                const previewRef = row.preview.newSite ?? row.preview.oldSite;
                const selected = row.changeId === selectedChangeId;
                const sitesExpanded = expandedEdgeId === row.changeId;
                return (
                  <div
                    key={row.changeId}
                    data-testid="edge-change-row"
                    data-change-id={row.changeId}
                    data-change-type={row.change}
                    data-edge-kind={row.kind}
                    data-source-label={sourceLabel}
                    data-target-label={targetLabel}
                    className={`group ${selected ? "bg-accent-tint" : "hover:bg-subtle"}`}
                  >
                    <div className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => onSelectEdge(row)}
                        className="w-full text-left"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5">
                            {selected && (
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                            )}
                            <span className={`rounded border px-1.5 py-0.25 text-[9px] font-medium ${badgeTone(row.change)}`}>
                              {formatChangeBadge(row.change)}
                            </span>
                            <span className="font-mono text-[9px] text-faint">
                              {row.kind}
                            </span>
                          </div>
                          <span className="font-mono text-[10px] cm-tabular text-muted">
                            站点 {row.oldCount} → {row.newCount}
                          </span>
                        </div>

                        <div className={`mt-1 truncate font-mono text-[11px] font-semibold ${selected ? "text-accent" : "text-ink"}`}>
                          {sourceLabel} → {targetLabel}
                        </div>

                        {previewRef && (
                          <div className="mt-0.5 truncate font-mono text-[10px] cm-tabular text-muted">
                            {previewRef.path}:{previewRef.range.startLineNumber}
                          </div>
                        )}

                        {row.reason && (
                          <div className="mt-0.5 font-mono text-[10px] text-warn">
                            reason: {row.reason}
                          </div>
                        )}
                      </button>

                      <div className="mt-1 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          data-testid="toggle-edge-sites-btn"
                          data-change-id={row.changeId}
                          onClick={() => setExpandedEdgeId(sitesExpanded ? null : row.changeId)}
                          className="text-[10px] text-accent hover:underline"
                        >
                          {sitesExpanded ? "收起调用站点" : "展开调用站点"}
                        </button>
                        {onInvestigateEdgeChange && (
                          <button
                            type="button"
                            data-testid="change-row-investigate-btn"
                            data-change-id={row.changeId}
                            onClick={() => onInvestigateEdgeChange(row)}
                            className={`cm-pressable rounded-md border border-accent-border bg-surface px-1.5 py-0.25 text-[10px] text-accent hover:bg-accent-tint transition-opacity ${
                              selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                            }`}
                          >
                            调查
                          </button>
                        )}
                      </div>
                    </div>

                    {sitesExpanded && repoId && base && head && (
                      <div className="px-3 pb-2">
                        <EdgeSitesSublist
                          repoId={repoId}
                          base={base}
                          head={head}
                          edgeRow={row}
                          selectedSiteId={selectedSiteId}
                          onSelectSite={onSelectEdgeSite}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {edgesQuery.hasNextPage && (
              <div className="border-t border-hairline p-2.5">
                <button
                  type="button"
                  data-testid="changes-load-more"
                  onClick={() => void edgesQuery.fetchNextPage()}
                  disabled={edgesQuery.isFetchingNextPage}
                  className="cm-pressable w-full rounded-md border border-hairline-strong bg-surface py-1.5 text-xs text-accent hover:bg-subtle disabled:opacity-45"
                >
                  {edgesQuery.isFetchingNextPage ? "加载中..." : "加载更多边"}
                </button>
              </div>
            )}
          </>
        )}

        {/* OBSERVATIONS TAB */}
        {pairReady && activeTab === "observations" && (
          <>
            {observationsQuery.isLoading && (
              <div className="p-4 text-center text-xs text-muted">正在加载观察变更...</div>
            )}
            {observationsQuery.isError &&
              (isResourceBusyError(observationsQuery.error) ? (
                <div className="p-2.5">
                  <ResourceBusyNotice
                    retrying={observationsQuery.isFetching}
                    detail={observationsQuery.error.message}
                    onRetry={() => {
                      void observationsQuery.refetch();
                      onRetryComparison?.();
                    }}
                  />
                </div>
              ) : (
                <div className="p-3 text-xs text-danger">
                  观察变更查询失败：{observationsQuery.error.message}
                </div>
              ))}
            {!observationsQuery.isLoading && !observationsQuery.isError && observationRows.length === 0 && (
              <div data-testid="changes-empty-observations" className="p-4 text-center text-xs text-muted space-y-2">
                <p>无匹配的观察变化。</p>
                {(obsChange || observationSymbolFilter) && (
                  <button
                    type="button"
                    data-testid="changes-clear-filters-btn"
                    onClick={() => {
                      setObsChange("");
                      if (observationSymbolFilter) onClearObservationSymbolFilter();
                    }}
                    className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] text-accent hover:bg-subtle"
                  >
                    清空筛选
                  </button>
                )}
              </div>
            )}
            <div className="divide-y divide-hairline">
              {observationRows.map((row) => {
                const ref = row.new?.site ?? row.old?.site;
                const selected = row.changeId === selectedChangeId;
                return (
                  <button
                    key={row.changeId}
                    type="button"
                    data-testid="observation-change-row"
                    data-change-id={row.changeId}
                    data-change-type={row.change}
                    onClick={() => onSelectObservation(row)}
                    className={`w-full px-3 py-2 text-left ${
                      selected ? "bg-accent-tint" : "hover:bg-subtle"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="flex items-center gap-1.5">
                        {selected && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                        )}
                        <span className={`rounded border px-1.5 py-0.25 text-[9px] font-medium ${badgeTone(row.change)}`}>
                          {formatChangeBadge(row.change)}
                        </span>
                      </span>
                      {ref && (
                        <span className="font-mono text-[9px] text-faint">
                          {ref.kind}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 font-mono text-[10px] text-ink">
                      {row.old ? `${row.old.resolution}${row.old.reason ? ` (${row.old.reason})` : ""}` : "—"}
                      {" → "}
                      {row.new ? `${row.new.resolution}${row.new.reason ? ` (${row.new.reason})` : ""}` : "—"}
                    </div>
                    {ref && (
                      <div className="mt-0.5 truncate font-mono text-[10px] cm-tabular text-muted" title={ref.path}>
                        {ref.path}:{ref.range.startLineNumber}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
            {observationsQuery.hasNextPage && (
              <div className="border-t border-hairline p-2.5">
                <button
                  type="button"
                  data-testid="changes-load-more"
                  onClick={() => void observationsQuery.fetchNextPage()}
                  disabled={observationsQuery.isFetchingNextPage}
                  className="cm-pressable w-full rounded-md border border-hairline-strong bg-surface py-1.5 text-xs text-accent hover:bg-subtle disabled:opacity-45"
                >
                  {observationsQuery.isFetchingNextPage ? "加载中..." : "加载更多观察"}
                </button>
              </div>
            )}
          </>
        )}
      </div>
        </>
      )}
    </section>
  );
}
