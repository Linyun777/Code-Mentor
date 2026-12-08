import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { ApiError } from "../../api/client";
import { useEvidenceQuery } from "../../api/queries";
import type { EvidenceResponse, SourceRange } from "../../api/types";
import { EmptyVernier } from "../../components/EmptyVernier";
import { resolveHighlightRange } from "../semantic/semanticModel";
import { useReaderPrefs } from "../source/readerPrefs";
import {
  formatChangeBadge,
  isIndexedFilePath,
  resolveDiffRenderMode,
  type DiffSideTarget,
  type DiffTarget,
  type SideFetchStatus,
} from "./changesModel";

const LazyDualDiffMonaco = lazy(() => import("./DualDiffMonaco"));
const LazySingleSideMonaco = lazy(() => import("./SingleSideMonaco"));

export interface DiffSideSelectionSnapshot {
  snapshotId: string;
  evidenceId: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
  selectedText: string;
}

export interface DiffSelectionTelemetry {
  mode: string;
  original: DiffSideSelectionSnapshot | null;
  modified: DiffSideSelectionSnapshot | null;
}

declare global {
  interface Window {
    __CODEMENTOR_DIFF_SELECTION__?: DiffSelectionTelemetry | null;
  }
}

function formatRange(range: SourceRange): string {
  return `L${range.startLineNumber}:${range.startColumn}–L${range.endLineNumber}:${range.endColumn}`;
}

function formatCompactRange(sel: DiffSideSelectionSnapshot | null): string {
  if (!sel) return "";
  return `${sel.startLineNumber}:${sel.startColumn}-${sel.endLineNumber}:${sel.endColumn}`;
}

function RestrictedCard({
  side,
  snapshotId,
  path,
  range,
}: {
  side: "old" | "new";
  snapshotId: string;
  path: string;
  range: SourceRange | null;
}) {
  return (
    <div
      data-testid={`diff-${side}-unavailable`}
      className="flex h-full flex-col items-center justify-center p-4 text-center space-y-2"
    >
      <span className="rounded-md border border-warn-border bg-warn-tint px-2 py-0.5 font-mono text-[11px] font-semibold text-warn">
        409 EVIDENCE_UNAVAILABLE
      </span>
      <p className="max-w-xs text-[11px] text-muted">
        该文件触发敏感内容保护，未保存源码正文。
      </p>
      <div className="w-full max-w-xs rounded-lg border border-hairline bg-stage px-2.5 py-2 text-left font-mono text-[10px] cm-tabular text-ink space-y-1">
        <div className="truncate">
          <span className="text-faint">snapshot: </span>
          <span data-testid={`diff-${side}-unavailable-snapshot`}>{snapshotId}</span>
        </div>
        <div className="truncate" title={path}>
          <span className="text-faint">path: </span>
          <span data-testid={`diff-${side}-unavailable-path`}>{path}</span>
        </div>
        {range && (
          <div>
            <span className="text-faint">range: </span>
            <span data-testid={`diff-${side}-unavailable-range`}>{formatRange(range)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function deriveSideStatus(
  target: DiffSideTarget | null,
  query: ReturnType<typeof useEvidenceQuery>,
): {
  status: SideFetchStatus;
  data: EvidenceResponse | null;
  unavailable: ApiError | null;
  otherError: Error | null;
} {
  if (!target) {
    return { status: "missing", data: null, unavailable: null, otherError: null };
  }
  if (!target.evidenceId) {
    return { status: "unavailable", data: null, unavailable: null, otherError: null };
  }
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.code === "EVIDENCE_UNAVAILABLE") {
      return { status: "unavailable", data: null, unavailable: query.error, otherError: null };
    }
    return { status: "error", data: null, unavailable: null, otherError: query.error };
  }
  if (query.data && query.data.snapshotId === target.snapshotId) {
    return { status: "readable", data: query.data, unavailable: null, otherError: null };
  }
  return { status: "loading", data: null, unavailable: null, otherError: null };
}

export interface DiffEvidencePanelProps {
  target: DiffTarget;
  baseCommit: string | null;
  headCommit: string | null;
  expanded?: boolean;
  onToggleExpand?: () => void;
}

export function DiffEvidencePanel({
  target,
  baseCommit,
  headCommit,
  expanded = false,
  onToggleExpand,
}: DiffEvidencePanelProps) {
  const { prefs, toggleWordWrap, setDiffViewMode, toggleHideUnchangedRegions } = useReaderPrefs();
  const oldTarget = target.kind === "evidence" ? target.old : null;
  const newTarget = target.kind === "evidence" ? target.new : null;

  // Non-indexed file cards pass null -> ZERO /evidence HTTP requests.
  const oldQuery = useEvidenceQuery(
    oldTarget?.evidenceId ? oldTarget.snapshotId : null,
    oldTarget?.evidenceId ?? null,
  );
  const newQuery = useEvidenceQuery(
    newTarget?.evidenceId ? newTarget.snapshotId : null,
    newTarget?.evidenceId ?? null,
  );

  const oldState = deriveSideStatus(oldTarget, oldQuery);
  const newState = deriveSideStatus(newTarget, newQuery);
  const renderMode = resolveDiffRenderMode(target, oldState.status, newState.status);

  const oldResolved = oldState.data
    ? resolveHighlightRange(oldState.data.range, oldTarget?.highlightRange, oldState.data.text)
    : null;
  const newResolved = newState.data
    ? resolveHighlightRange(newState.data.range, newTarget?.highlightRange, newState.data.text)
    : null;

  const [origSel, setOrigSel] = useState<DiffSideSelectionSnapshot | null>(null);
  const [modSel, setModSel] = useState<DiffSideSelectionSnapshot | null>(null);

  // Sync live telemetry whenever render mode or side selection updates.
  useEffect(() => {
    if (renderMode !== "dual_diff" && renderMode !== "split_fallback") {
      setOrigSel(null);
      setModSel(null);
      window.__CODEMENTOR_DIFF_SELECTION__ = { mode: renderMode, original: null, modified: null };
      return;
    }
    window.__CODEMENTOR_DIFF_SELECTION__ = {
      mode: renderMode,
      original: oldState.status === "readable" ? origSel : null,
      modified: newState.status === "readable" ? modSel : null,
    };
  }, [renderMode, oldState.status, newState.status, origSel, modSel]);

  // Clear side selection immediately if a side stops being readable (e.g. switches to 409/missing).
  useEffect(() => {
    if (oldState.status !== "readable") setOrigSel(null);
  }, [oldState.status]);

  useEffect(() => {
    if (newState.status !== "readable") setModSel(null);
  }, [newState.status]);

  useEffect(() => {
    return () => {
      window.__CODEMENTOR_DIFF_SELECTION__ = null;
    };
  }, []);

  const handleDualSelection = useCallback(
    (orig: DiffSideSelectionSnapshot | null, mod: DiffSideSelectionSnapshot | null) => {
      setOrigSel(orig);
      setModSel(mod);
    },
    [],
  );

  const handleSingleOldSelection = useCallback((sel: DiffSideSelectionSnapshot | null) => {
    setOrigSel(sel);
  }, []);

  const handleSingleNewSelection = useCallback((sel: DiffSideSelectionSnapshot | null) => {
    setModSel(sel);
  }, []);

  return (
    <section
      data-testid="diff-evidence-panel"
      data-render-mode={renderMode}
      data-original-range={formatCompactRange(oldState.status === "readable" ? origSel : null)}
      data-modified-range={formatCompactRange(newState.status === "readable" ? modSel : null)}
      className="flex min-h-0 flex-1 flex-col bg-surface"
    >
      {/* Top Evidence Bar */}
      <div className="border-b border-hairline bg-stage px-3 py-2 text-xs space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="text-[11px] font-semibold tracking-wide text-muted">
            双侧源码与证据对比
          </span>
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] cm-tabular">
            <span className="text-danger">旧 {baseCommit ? baseCommit.slice(0, 7) : "—"}</span>
            <span className="text-faint">→</span>
            <span className="text-ok">新 {headCommit ? headCommit.slice(0, 7) : "—"}</span>
            {renderMode === "dual_diff" && (
              <>
                <div
                  role="group"
                  aria-label="Diff 视图模式"
                  className="inline-flex shrink-0 items-center rounded-md border border-hairline-strong bg-surface p-0.5 font-sans text-[10px]"
                >
                  <button
                    type="button"
                    data-testid="diff-mode-inline"
                    aria-pressed={prefs.diffViewMode === "inline"}
                    onClick={() => setDiffViewMode("inline")}
                    className={`cm-pressable rounded px-1.5 py-0.25 whitespace-nowrap font-medium ${
                      prefs.diffViewMode === "inline"
                        ? "bg-accent-tint text-accent"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    行内
                  </button>
                  <button
                    type="button"
                    data-testid="diff-mode-side"
                    aria-pressed={prefs.diffViewMode === "side-by-side"}
                    onClick={() => setDiffViewMode("side-by-side")}
                    className={`cm-pressable rounded px-1.5 py-0.25 whitespace-nowrap font-medium ${
                      prefs.diffViewMode === "side-by-side"
                        ? "bg-accent-tint text-accent"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    并排
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="diff-hide-unchanged-btn"
                  aria-pressed={prefs.hideUnchangedRegions}
                  title={
                    prefs.hideUnchangedRegions
                      ? "显示全部未改动代码"
                      : "折叠未改动区域，仅看改动上下文"
                  }
                  onClick={toggleHideUnchangedRegions}
                  className={`cm-pressable inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-2 py-0.5 font-sans text-[10px] font-medium ${
                    prefs.hideUnchangedRegions
                      ? "border-accent-border bg-accent-tint text-accent"
                      : "border-hairline-strong bg-surface text-muted hover:text-ink"
                  }`}
                >
                  仅看改动
                </button>
              </>
            )}
            {(renderMode === "dual_diff" || renderMode === "split_fallback") && (
              <button
                type="button"
                data-testid="diff-word-wrap-btn"
                aria-pressed={prefs.wordWrap}
                title={prefs.wordWrap ? "关闭自动换行" : "开启自动换行"}
                onClick={toggleWordWrap}
                className={`cm-pressable inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-2 py-0.5 font-sans text-[10px] font-medium ${
                  prefs.wordWrap
                    ? "border-accent-border bg-accent-tint text-accent"
                    : "border-hairline-strong bg-surface text-muted hover:text-ink"
                }`}
              >
                换行
              </button>
            )}
            {onToggleExpand && (
              <button
                type="button"
                data-testid="diff-expand-btn"
                aria-expanded={expanded}
                title={expanded ? "恢复分栏（Esc）" : "全宽展开 Diff"}
                onClick={onToggleExpand}
                className={`cm-pressable inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-2 py-0.5 font-sans text-[10px] font-medium ${
                  expanded
                    ? "border-accent-border bg-accent-tint text-accent"
                    : "border-hairline-strong bg-surface text-muted hover:text-ink"
                }`}
              >
                {expanded ? "恢复分栏" : "展开"}
              </button>
            )}
          </div>
        </div>

        {target.kind !== "none" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span data-testid="diff-target-title" className="truncate font-mono text-ink" title={target.title}>
              {target.title}
            </span>
            {target.kind === "evidence" && target.subtitle && (
              <span className="shrink-0 font-mono text-[10px] text-accent">{target.subtitle}</span>
            )}
          </div>
        ) : (
          <div className="text-[11px] text-faint">
            点击左侧变更条目或影响子图中的节点/边，按旧/新两侧独立加载本地只读源码证据
          </div>
        )}
      </div>

      {/* Body */}
      <div className="flex min-h-0 flex-1 flex-col">
        {renderMode === "empty" && (
          <EmptyVernier
            title="未选中变更条目"
            subtitle="选中符号查看双侧声明 Diff，选中边或站点查看具体调用点源码证据。"
          />
        )}

        {renderMode === "file_card" && target.kind === "file" && (
          <div
            data-testid="non-indexed-file-card"
            data-file-path={target.title}
            className="flex h-full flex-col items-center justify-center p-6"
          >
            <div className="w-full max-w-lg rounded-xl border border-hairline-strong bg-stage p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-semibold text-ink break-all">
                  {target.title}
                </span>
                <span className="shrink-0 rounded border border-accent-border bg-accent-tint px-2 py-0.5 text-[10px] font-medium text-accent">
                  {formatChangeBadge(target.row.change)}
                </span>
              </div>

              <p className="text-[11px] text-muted">
                {isIndexedFilePath(target.title)
                  ? "如需查看代码 Diff，请切换至「符号」或「边」标签。"
                  : "非 TS/JS 索引文件，仅展示变更元数据。"}
              </p>

              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-hairline bg-hairline text-[11px]">
                <div className="bg-surface p-2.5 font-mono cm-tabular space-y-1">
                  <div className="text-[10px] font-semibold text-danger">旧版本 (base)</div>
                  {target.row.old ? (
                    <>
                      <div className="truncate text-ink" title={target.row.old.path}>
                        path: {target.row.old.path}
                      </div>
                      <div className="text-muted">mode: {target.row.old.mode ?? "—"}</div>
                      <div className="truncate text-faint" title={target.row.old.blobOid ?? ""}>
                        blob: {target.row.old.blobOid ? target.row.old.blobOid.slice(0, 12) : "—"}
                      </div>
                    </>
                  ) : (
                    <div className="text-faint">该版本无此文件</div>
                  )}
                </div>

                <div className="bg-surface p-2.5 font-mono cm-tabular space-y-1">
                  <div className="text-[10px] font-semibold text-ok">新版本 (head)</div>
                  {target.row.new ? (
                    <>
                      <div className="truncate text-ink" title={target.row.new.path}>
                        path: {target.row.new.path}
                      </div>
                      <div className="text-muted">mode: {target.row.new.mode ?? "—"}</div>
                      <div className="truncate text-faint" title={target.row.new.blobOid ?? ""}>
                        blob: {target.row.new.blobOid ? target.row.new.blobOid.slice(0, 12) : "—"}
                      </div>
                    </>
                  ) : (
                    <div className="text-faint">该版本无此文件</div>
                  )}
                </div>
              </div>

              {(target.row.similarity !== null || target.row.reason) && (
                <div className="flex flex-wrap gap-3 font-mono text-[10px] cm-tabular text-muted">
                  {target.row.similarity !== null && <span>similarity: {target.row.similarity}%</span>}
                  {target.row.reason && <span className="text-warn">reason: {target.row.reason}</span>}
                </div>
              )}
            </div>
          </div>
        )}

        {renderMode === "loading" && (
          <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
            正在从本地快照并行读取旧/新双侧源码证据...
          </div>
        )}

        {renderMode === "dual_diff" &&
          oldTarget?.evidenceId &&
          newTarget?.evidenceId &&
          oldState.data &&
          newState.data &&
          oldResolved &&
          newResolved && (
            <div
              data-testid="dual-diff-panel"
              data-diff-view-mode={prefs.diffViewMode}
              className="flex min-h-0 flex-1 flex-col"
            >
              <div className="grid grid-cols-2 border-b border-hairline bg-stage text-[10px] font-mono cm-tabular">
                <div className="flex items-center justify-between gap-2 border-r border-hairline px-2.5 py-1.5">
                  <span className="truncate text-danger" title={oldState.data.path}>
                    旧：{oldState.data.path}
                  </span>
                  <span
                    data-testid="diff-old-range"
                    data-is-excerpt={oldResolved.isExcerpt ? "true" : "false"}
                    title={oldResolved.isExcerpt ? `锚点原范围 ${formatRange(oldState.data.range)}` : undefined}
                    className="shrink-0 rounded border border-danger-border bg-danger-tint px-1.5 py-0.25 text-danger"
                  >
                    {formatRange(oldResolved.range)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                  <span className="truncate text-ok" title={newState.data.path}>
                    新：{newState.data.path}
                  </span>
                  <span
                    data-testid="diff-new-range"
                    data-is-excerpt={newResolved.isExcerpt ? "true" : "false"}
                    title={newResolved.isExcerpt ? `锚点原范围 ${formatRange(newState.data.range)}` : undefined}
                    className="shrink-0 rounded border border-ok-border bg-ok-tint px-1.5 py-0.25 text-ok"
                  >
                    {formatRange(newResolved.range)}
                  </span>
                </div>
              </div>
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
                    正在加载双侧 Diff 编辑器...
                  </div>
                }
              >
                <LazyDualDiffMonaco
                  oldData={oldState.data}
                  oldEvidenceId={oldTarget.evidenceId}
                  oldRange={oldResolved.range}
                  newData={newState.data}
                  newEvidenceId={newTarget.evidenceId}
                  newRange={newResolved.range}
                  onSelectionChange={handleDualSelection}
                />
              </Suspense>
            </div>
          )}

        {renderMode === "split_fallback" && (
          <div
            data-testid="split-fallback-panel"
            className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-hairline"
          >
            {/* Old Side */}
            <div data-testid="diff-side-old" className="flex min-h-0 flex-col">
              <div className="flex items-center justify-between gap-1.5 border-b border-hairline bg-stage px-2.5 py-1.5 font-mono text-[10px] cm-tabular">
                <span className="truncate text-danger" title={oldTarget?.path ?? ""}>
                  旧：{oldTarget ? oldTarget.path : "无"}
                </span>
                {oldTarget && (
                  <span
                    data-testid="diff-old-range"
                    data-is-excerpt={oldResolved?.isExcerpt ? "true" : "false"}
                    className="shrink-0 rounded border border-danger-border bg-danger-tint px-1.5 py-0.25 text-danger"
                  >
                    {formatRange(oldResolved?.range ?? oldTarget.range)}
                  </span>
                )}
              </div>
              <div className="flex min-h-0 flex-1 flex-col">
                {oldState.status === "missing" && (
                  <div
                    data-testid="diff-old-missing"
                    className="flex h-full items-center justify-center p-4 text-center text-xs text-faint"
                  >
                    该版本无此声明
                  </div>
                )}
                {oldState.status === "loading" && (
                  <div className="flex h-full items-center justify-center p-4 text-xs text-muted">
                    读取旧版本证据中...
                  </div>
                )}
                {oldState.status === "unavailable" && oldTarget && (
                  <RestrictedCard
                    side="old"
                    snapshotId={oldState.unavailable?.body.snapshotId ?? oldTarget.snapshotId}
                    path={oldState.unavailable?.body.path ?? oldTarget.path}
                    range={oldState.unavailable?.body.range ?? oldTarget.range}
                  />
                )}
                {oldState.status === "error" && (
                  <div className="flex h-full items-center justify-center p-4 text-xs text-danger">
                    读取旧侧证据失败：{oldState.otherError?.message}
                  </div>
                )}
                {oldState.status === "readable" && oldState.data && oldTarget?.evidenceId && oldResolved && (
                  <Suspense
                    fallback={
                      <div className="flex h-full items-center justify-center p-4 text-xs text-muted">
                        正在加载只读源码编辑器...
                      </div>
                    }
                  >
                    <LazySingleSideMonaco
                      side="old"
                      data={oldState.data}
                      evidenceId={oldTarget.evidenceId}
                      highlightRange={oldResolved.range}
                      onSelectionChange={handleSingleOldSelection}
                    />
                  </Suspense>
                )}
              </div>
            </div>

            {/* New Side */}
            <div data-testid="diff-side-new" className="flex min-h-0 flex-col">
              <div className="flex items-center justify-between gap-1.5 border-b border-hairline bg-stage px-2.5 py-1.5 font-mono text-[10px] cm-tabular">
                <span className="truncate text-ok" title={newTarget?.path ?? ""}>
                  新：{newTarget ? newTarget.path : "无"}
                </span>
                {newTarget && (
                  <span
                    data-testid="diff-new-range"
                    data-is-excerpt={newResolved?.isExcerpt ? "true" : "false"}
                    className="shrink-0 rounded border border-ok-border bg-ok-tint px-1.5 py-0.25 text-ok"
                  >
                    {formatRange(newResolved?.range ?? newTarget.range)}
                  </span>
                )}
              </div>
              <div className="flex min-h-0 flex-1 flex-col">
                {newState.status === "missing" && (
                  <div
                    data-testid="diff-new-missing"
                    className="flex h-full items-center justify-center p-4 text-center text-xs text-faint"
                  >
                    该版本无此声明
                  </div>
                )}
                {newState.status === "loading" && (
                  <div className="flex h-full items-center justify-center p-4 text-xs text-muted">
                    读取新版本证据中...
                  </div>
                )}
                {newState.status === "unavailable" && newTarget && (
                  <RestrictedCard
                    side="new"
                    snapshotId={newState.unavailable?.body.snapshotId ?? newTarget.snapshotId}
                    path={newState.unavailable?.body.path ?? newTarget.path}
                    range={newState.unavailable?.body.range ?? newTarget.range}
                  />
                )}
                {newState.status === "error" && (
                  <div className="flex h-full items-center justify-center p-4 text-xs text-danger">
                    读取新侧证据失败：{newState.otherError?.message}
                  </div>
                )}
                {newState.status === "readable" && newState.data && newTarget?.evidenceId && newResolved && (
                  <Suspense
                    fallback={
                      <div className="flex h-full items-center justify-center p-4 text-xs text-muted">
                        正在加载只读源码编辑器...
                      </div>
                    }
                  >
                    <LazySingleSideMonaco
                      side="new"
                      data={newState.data}
                      evidenceId={newTarget.evidenceId}
                      highlightRange={newResolved.range}
                      onSelectionChange={handleSingleNewSelection}
                    />
                  </Suspense>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
