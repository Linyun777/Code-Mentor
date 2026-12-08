import { useRef, useState, type FormEvent } from "react";
import type { ApiError } from "../../api/client";
import { importRecoveryHint, isResourceBusyError } from "../../api/resourceBusy";
import type { ImportStatus, RepoItem, RepoStatus } from "../../api/types";
import { PrecisionTicks } from "../../components/PrecisionTicks";
import { ResourceBusyNotice } from "../../components/ResourceBusyNotice";

const PHASE_LABELS: Record<ImportStatus["phase"], string> = {
  checking: "校验 Git 与工作区",
  planning: "规划 tsconfig",
  analyzing: "分析 Program",
  verifying: "复检输入一致性",
  publishing: "原子发布快照",
  done: "已完成",
};

const CHANGE_LABELS: Record<string, string> = {
  staged: "已暂存",
  unstaged: "未暂存",
  untracked: "未跟踪",
  renamed: "重命名",
  conflicted: "合并冲突",
  submodule: "子模块变更",
};



interface RepoPanelProps {
  repos: RepoItem[];
  reposLoading: boolean;
  reposError: Error | null;
  selectedRepoId: string | null;
  selectedSnapshotId: string | null;
  repoStatus: RepoStatus | undefined;
  activeImport: ImportStatus | undefined;
  activeRunId: string | null;
  pollDisconnected: boolean;
  submitError: ApiError | Error | null;
  isSubmitting: boolean;
  takeoverNotice: string | null;
  pendingNewSnapshotId: string | null;
  sessionPathForRepo: string | null;
  onSelectRepo: (repoId: string) => void;
  onSubmitImport: (absPath: string) => void;
  onRetryImport: () => boolean;
  onSwitchToNewSnapshot: (snapshotId: string) => void;
  onToggleCoverage: () => void;
  coverageOpen: boolean;
}

export function RepoPanel({
  repos,
  reposLoading,
  reposError,
  selectedRepoId,
  selectedSnapshotId,
  repoStatus,
  activeImport,
  activeRunId,
  pollDisconnected,
  submitError,
  isSubmitting,
  takeoverNotice,
  pendingNewSnapshotId,
  sessionPathForRepo,
  onSelectRepo,
  onSubmitImport,
  onRetryImport,
  onSwitchToNewSnapshot,
  onToggleCoverage,
  coverageOpen,
}: RepoPanelProps) {
  const [pathInput, setPathInput] = useState("");
  const [retryPrompt, setRetryPrompt] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    setRetryPrompt(null);
    onSubmitImport(trimmed);
  };

  const handleRetryClick = () => {
    const started = onRetryImport();
    if (!started) {
      setRetryPrompt("当前浏览器会话未保存该仓库的本机路径，请在上方重新输入绝对路径后确认导入。");
      inputRef.current?.focus();
    } else {
      setRetryPrompt(null);
    }
  };

  const showRun = activeImport && (!selectedRepoId || activeImport.repoId === selectedRepoId);
  const failedChanges =
    showRun && activeImport.state === "failed" && activeImport.error?.details?.changes
      ? Object.entries(activeImport.error.details.changes).filter(([, count]) => count > 0)
      : [];

  const importProgress =
    showRun && activeImport.programsPlanned && activeImport.programsPlanned > 0
      ? Math.min(1, (activeImport.programsCompleted ?? 0) / activeImport.programsPlanned)
      : 0.2;

  return (
    <section className="border-b border-hairline bg-stage p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold tracking-wide text-muted">
          仓库与快照
        </span>
        {selectedSnapshotId && (
          <button
            type="button"
            data-testid="toggle-coverage-btn"
            onClick={onToggleCoverage}
            className={`cm-pressable rounded-md border px-2 py-0.5 text-[11px] font-medium ${
              coverageOpen
                ? "border-accent-border bg-accent-tint text-accent"
                : "border-hairline-strong bg-surface text-muted hover:text-ink"
            }`}
          >
            {coverageOpen ? "收起覆盖与诊断" : "覆盖与诊断"}
          </button>
        )}
      </div>

      {/* Repository Selector */}
      <div>
        <label htmlFor="repo-select" className="sr-only">
          选择已导入仓库
        </label>
        <select
          id="repo-select"
          data-testid="repo-select"
          value={selectedRepoId ?? ""}
          onChange={(e) => e.target.value && onSelectRepo(e.target.value)}
          disabled={reposLoading || repos.length === 0}
          className="cm-select w-full rounded-md border border-hairline-strong bg-surface px-2.5 py-1.5 text-xs text-ink focus:border-accent focus:outline-none disabled:opacity-45"
        >
          {repos.length === 0 ? (
            <option value="">{reposLoading ? "加载仓库中..." : "暂无已导入仓库"}</option>
          ) : (
            <>
              {!selectedRepoId && <option value="">选择仓库...</option>}
              {repos.map((repo) => (
                <option key={repo.repoId} value={repo.repoId}>
                  {repo.name} {repo.currentSnapshotId ? "" : "(无正式快照)"}
                </option>
              ))}
            </>
          )}
        </select>
        {reposError && (
          <p className="mt-1 text-[11px] text-danger">加载仓库列表失败：{reposError.message}</p>
        )}
      </div>

      {/* Local Path Import Form */}
      <div className="space-y-1">
        <form onSubmit={handleSubmit} className="flex gap-1.5">
          <input
            ref={inputRef}
            type="text"
            data-testid="import-path-input"
            aria-label="本机仓库绝对路径"
            placeholder="输入本机干净 Git 仓库的绝对路径"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-hairline-strong bg-surface px-2.5 py-1.5 font-mono text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none"
          />
          <button
            type="submit"
            data-testid="import-submit-btn"
            disabled={isSubmitting || !pathInput.trim()}
            className="cm-pressable shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isSubmitting ? "提交中" : "导入"}
          </button>
        </form>
        <p data-testid="import-path-hint" className="text-[10px] text-faint">
          仅索引 TS/TSX，请确保依赖已就绪。
        </p>
      </div>

      {retryPrompt && (
        <div
          data-testid="retry-path-prompt"
          className="rounded-md border border-warn-border bg-warn-tint px-2.5 py-1.5 text-[11px] text-warn"
        >
          {retryPrompt}
        </div>
      )}

      {submitError && (
        <div
          data-testid="import-submit-error"
          data-error-code={"code" in submitError ? submitError.code : "ERROR"}
          className={
            isResourceBusyError(submitError)
              ? ""
              : "rounded-md border border-danger-border bg-danger-tint px-2.5 py-1.5 text-[11px] text-ink space-y-1"
          }
        >
          {isResourceBusyError(submitError) ? (
            <ResourceBusyNotice
              compact
              retrying={isSubmitting}
              detail={submitError.message}
              onRetry={() => {
                const trimmed = pathInput.trim();
                if (trimmed) {
                  setRetryPrompt(null);
                  onSubmitImport(trimmed);
                } else {
                  handleRetryClick();
                }
              }}
            />
          ) : (
            <>
              <div>
                <span className="font-mono font-semibold text-danger">
                  {"code" in submitError ? submitError.code : "ERROR"}
                </span>
                ：{submitError.message}
              </div>
              {"code" in submitError && importRecoveryHint(submitError.code) && (
                <p data-testid="import-recovery-hint" className="text-[11px] text-warn">
                  {importRecoveryHint(submitError.code)}
                </p>
              )}
              {"requestId" in submitError && submitError.requestId && (
                <p data-testid="import-request-id" className="font-mono text-[10px] cm-tabular text-faint">
                  请求编号 {submitError.requestId}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {takeoverNotice && (
        <div
          data-testid="import-takeover-notice"
          className="rounded-md border border-accent-border bg-accent-tint px-2.5 py-1.5 text-[11px] text-ink"
        >
          {takeoverNotice}
        </div>
      )}

      {/* Active Import Progress */}
      {showRun && activeImport.state === "running" && (
        <div
          data-testid="import-progress"
          data-run-id={activeImport.runId}
          data-phase={activeImport.phase}
          className="rounded-md border border-accent-border bg-surface px-2.5 py-2 text-[11px] space-y-1.5"
        >
          <div className="flex items-center justify-between text-ink">
            <span className="font-medium">
              导入中 · {PHASE_LABELS[activeImport.phase]}
            </span>
            <span className="font-mono cm-tabular text-accent">
              Program {activeImport.programsCompleted ?? 0}/{activeImport.programsPlanned ?? "?"}
            </span>
          </div>
          <PrecisionTicks progress={importProgress} ticks={25} />
          <div className="flex items-center justify-between text-[10px] text-faint">
            <span className="font-mono cm-tabular">run {activeImport.runId.slice(0, 8)}</span>
            {pollDisconnected && <span className="text-warn">连接中断，重试轮询中...</span>}
          </div>
        </div>
      )}

      {/* Disconnected initial poll before first status payload arrives */}
      {!showRun && activeRunId && pollDisconnected && (
        <div
          data-testid="import-poll-disconnected"
          className="rounded-md border border-warn-border bg-warn-tint px-2.5 py-1.5 text-[11px] text-warn"
        >
          与本地服务的轮询连接中断（run {activeRunId.slice(0, 8)}），恢复后将自动继续查询。
        </div>
      )}

      {/* Failed Import Feedback */}
      {showRun && activeImport.state === "failed" && activeImport.error && (
        <div
          data-testid="import-error"
          data-error-code={activeImport.error.code}
          className="rounded-md border border-danger-border bg-danger-tint px-2.5 py-2 text-[11px] space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono font-semibold text-danger">{activeImport.error.code}</span>
            <button
              type="button"
              data-testid="import-retry-btn"
              onClick={handleRetryClick}
              className="cm-pressable rounded-md border border-danger-border bg-surface px-2 py-0.5 text-[11px] font-medium text-danger hover:bg-subtle"
            >
              {sessionPathForRepo ? "重试导入" : "重新输入路径"}
            </button>
          </div>
          <p className="text-ink">{activeImport.error.message}</p>
          {importRecoveryHint(activeImport.error.code) && (
            <p data-testid="import-recovery-hint" className="text-[11px] text-warn">
              {importRecoveryHint(activeImport.error.code)}
            </p>
          )}
          {failedChanges.length > 0 && (
            <div data-testid="dirty-tree-details" className="flex flex-wrap gap-1.5 pt-0.5">
              {failedChanges.map(([category, count]) => (
                <span
                  key={category}
                  className="rounded border border-danger-border bg-surface px-1.5 py-0.5 font-mono text-[10px] cm-tabular text-danger"
                >
                  {CHANGE_LABELS[category] ?? category}: {count}
                </span>
              ))}
            </div>
          )}
          {selectedSnapshotId && activeImport.error.code !== "IMPORT_MEMORY_LIMIT" && (
            <p className="text-[10px] text-muted">旧正式快照仍可继续浏览与查看源码。</p>
          )}
          <p className="font-mono text-[10px] cm-tabular text-faint">run {activeImport.runId.slice(0, 8)}</p>
        </div>
      )}

      {/* Last run failed without activeImport loaded yet (e.g. after refresh on a repo with no snapshot) */}
      {!showRun && repoStatus?.lastRun?.state === "failed" && (
        <div
          data-testid="last-run-failed"
          className="rounded-md border border-warn-border bg-warn-tint px-2.5 py-1.5 text-[11px] text-ink flex items-center justify-between gap-2"
        >
          <span>
            最近导入失败：<span className="font-mono text-warn">{repoStatus.lastRun.errorCode ?? "FAILED"}</span>
          </span>
          <button
            type="button"
            onClick={handleRetryClick}
            className="cm-pressable shrink-0 rounded-md border border-warn-border bg-surface px-2 py-0.5 text-[10px] font-medium text-warn hover:bg-subtle"
          >
            重新导入
          </button>
        </div>
      )}

      {/* New Snapshot Ready Prompt */}
      {pendingNewSnapshotId && pendingNewSnapshotId !== selectedSnapshotId && (
        <div
          data-testid="new-snapshot-banner"
          className="rounded-md border border-ok-border bg-ok-tint px-2.5 py-1.5 text-[11px] text-ink flex items-center justify-between gap-2"
        >
          <span className="cm-tabular">
            新快照 <span className="font-mono text-ok">{pendingNewSnapshotId.slice(0, 8)}</span> 已就绪
          </span>
          <button
            type="button"
            data-testid="switch-snapshot-btn"
            onClick={() => onSwitchToNewSnapshot(pendingNewSnapshotId)}
            className="cm-pressable shrink-0 rounded-md bg-accent px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-accent-hover"
          >
            切换
          </button>
        </div>
      )}

      {/* Compact Snapshot Meta */}
      {repoStatus && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] cm-tabular text-muted">
          {repoStatus.commit ? (
            <span data-testid="repo-commit" className="font-mono text-ink">
              commit {repoStatus.commit.slice(0, 7)}
            </span>
          ) : (
            <span className="text-faint">尚未发布正式快照</span>
          )}
          {repoStatus.coverage && (
            <>
              <span data-testid="coverage-summary-programs">
                Programs {repoStatus.coverage.programsCompleted}/{repoStatus.coverage.programsPlanned}
              </span>
              <span data-testid="coverage-summary-files">
                文件 {repoStatus.coverage.coveredFileCount}/{repoStatus.coverage.trackedFileCount}
              </span>
              <span data-testid="coverage-summary-workspace">
                WS {repoStatus.coverage.workspaceModuleResolved}/{repoStatus.coverage.workspaceModuleTotal}
              </span>
            </>
          )}
        </div>
      )}
    </section>
  );
}
