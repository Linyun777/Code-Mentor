import type { Diagnostic, SnapshotDetail } from "../../api/types";
import { useDiagnosticsQuery } from "../../api/queries";
import { PrecisionTicks } from "../../components/PrecisionTicks";

interface CoverageDrawerProps {
  snapshot: SnapshotDetail | undefined;
  open: boolean;
  onClose: () => void;
}

export function CoverageDrawer({ snapshot, open, onClose }: CoverageDrawerProps) {
  const diagnosticsQuery = useDiagnosticsQuery(snapshot?.snapshotId ?? null, open);

  if (!open || !snapshot) return null;

  const { coverage } = snapshot;
  const diagnostics: Diagnostic[] =
    diagnosticsQuery.data?.pages.flatMap((page) => page.items) ?? snapshot.diagnostics.items;
  const fileRatio =
    coverage.trackedFileCount > 0 ? coverage.coveredFileCount / coverage.trackedFileCount : 1;

  return (
    <div
      data-testid="coverage-panel"
      className="cm-panel-enter border-b border-hairline bg-surface px-4 py-3 text-xs text-ink"
    >
      <div className="flex items-center justify-between gap-4 pb-2.5 border-b border-hairline">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-ink">快照覆盖与诊断</span>
          <span className="font-mono text-[11px] cm-tabular text-accent" data-testid="snapshot-full-commit">
            {snapshot.commit}
          </span>
          <span className="font-mono text-[11px] cm-tabular text-faint">
            snapshot {snapshot.snapshotId.slice(0, 12)}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2.5 py-0.5 text-[11px] text-muted hover:text-ink"
        >
          关闭
        </button>
      </div>

      <div className="grid grid-cols-1 gap-5 pt-3 lg:grid-cols-3">
        {/* Metrics */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wide text-muted">覆盖统计</span>
            <span className="font-mono text-[11px] cm-tabular text-accent">
              {Math.round(fileRatio * 100)}%
            </span>
          </div>
          <PrecisionTicks progress={fileRatio} ticks={30} />
          <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-hairline bg-hairline text-[11px]">
            <div className="bg-stage px-2.5 py-2">
              <dt className="text-muted">Programs</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold cm-tabular text-ink" data-testid="cov-programs">
                {coverage.programsCompleted}/{coverage.programsPlanned}
              </dd>
            </div>
            <div className="bg-stage px-2.5 py-2">
              <dt className="text-muted">业务文件覆盖</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold cm-tabular text-ink" data-testid="cov-files">
                {coverage.coveredFileCount}/{coverage.trackedFileCount}
              </dd>
            </div>
            <div className="bg-stage px-2.5 py-2">
              <dt className="text-muted">Workspace 模块</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold cm-tabular text-ink" data-testid="cov-workspace">
                {coverage.workspaceModuleResolved}/{coverage.workspaceModuleTotal}
              </dd>
            </div>
            <div className="bg-stage px-2.5 py-2">
              <dt className="text-muted">跨 Program 冲突 / 受限证据</dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold cm-tabular text-ink" data-testid="cov-conflicts">
                {coverage.conflictSiteCount} / {coverage.unavailableEvidenceCount}
              </dd>
            </div>
          </dl>
        </div>

        {/* Uncovered Files */}
        <div className="space-y-2">
          <div className="text-[11px] font-semibold tracking-wide text-muted cm-tabular">
            未覆盖文件 ({coverage.uncoveredFiles.length})
          </div>
          {coverage.uncoveredFiles.length === 0 ? (
            <p className="text-[11px] text-faint">全部跟踪业务文件均已被 Program 覆盖。</p>
          ) : (
            <ul
              data-testid="uncovered-files-list"
              className="max-h-36 overflow-y-auto rounded-lg border border-hairline bg-stage divide-y divide-hairline"
            >
              {coverage.uncoveredFiles.map((file) => (
                <li key={file.path} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
                  <span className="truncate font-mono text-ink">{file.path}</span>
                  <span className="shrink-0 font-mono text-[10px] text-faint">
                    {file.reason}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Paginated Diagnostics */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wide text-muted cm-tabular">
              分析诊断 ({diagnostics.length}{diagnosticsQuery.hasNextPage ? "+" : ""})
            </span>
            {diagnosticsQuery.isFetching && (
              <span className="text-[10px] text-accent">加载中...</span>
            )}
          </div>
          {diagnostics.length === 0 ? (
            <p data-testid="diagnostics-empty" className="text-[11px] text-faint">
              当前快照无告警诊断。
            </p>
          ) : (
            <div className="space-y-1.5">
              <ul
                data-testid="diagnostics-list"
                className="max-h-36 overflow-y-auto rounded-lg border border-hairline bg-stage divide-y divide-hairline"
              >
                {diagnostics.map((item, idx) => (
                  <li
                    key={`${item.programId}:${item.path ?? ""}:${item.range?.startOffset ?? -1}:${item.code}:${idx}`}
                    className="px-2.5 py-1.5 text-[11px] space-y-0.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="rounded border border-warn-border bg-warn-tint px-1.5 py-0.5 font-mono text-[10px] text-warn">
                        {item.code}
                      </span>
                      <span className="truncate font-mono text-[10px] cm-tabular text-faint">
                        {item.path ?? item.programId}
                        {item.range ? `:${item.range.startLineNumber}` : ""}
                      </span>
                    </div>
                    <p className="text-muted">{item.message}</p>
                  </li>
                ))}
              </ul>
              {diagnosticsQuery.hasNextPage && (
                <button
                  type="button"
                  data-testid="diagnostics-load-more"
                  disabled={diagnosticsQuery.isFetchingNextPage}
                  onClick={() => diagnosticsQuery.fetchNextPage()}
                  className="cm-pressable w-full rounded-md border border-hairline-strong bg-stage py-1 text-[11px] text-ink hover:bg-subtle disabled:opacity-45"
                >
                  {diagnosticsQuery.isFetchingNextPage ? "加载中..." : "加载更多诊断"}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
