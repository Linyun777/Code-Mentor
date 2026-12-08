import { lazy, Suspense, useEffect, useState } from "react";
import { ApiError } from "../../api/client";
import { useEvidenceQuery } from "../../api/queries";
import type { SourceRange } from "../../api/types";
import { EmptyVernier } from "../../components/EmptyVernier";
import { resolveHighlightRange } from "../semantic/semanticModel";
import type { LiveSelectionSnapshot } from "./SourceMonacoViewer";
import { useReaderPrefs } from "./readerPrefs";

const LazySourceMonacoViewer = lazy(() => import("./SourceMonacoViewer"));

interface SourcePanelProps {
  snapshotId: string | null;
  commit: string | null;
  evidenceId: string | null;
  evidenceLabel: string | null;
  highlightRange?: SourceRange | null;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onFirstVisibleSource?: () => void;
}

function formatRange(range: SourceRange): string {
  return `L${range.startLineNumber}:${range.startColumn}–L${range.endLineNumber}:${range.endColumn}`;
}

export function SourcePanel({
  snapshotId,
  commit,
  evidenceId,
  evidenceLabel,
  highlightRange = null,
  expanded = false,
  onToggleExpand,
  onFirstVisibleSource,
}: SourcePanelProps) {
  const { prefs, toggleWordWrap } = useReaderPrefs();
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [liveSelection, setLiveSelection] = useState<LiveSelectionSnapshot | null>(null);
  const [editorRequested, setEditorRequested] = useState(false);

  const evidenceQuery = useEvidenceQuery(snapshotId, evidenceId);

  const unavailableError =
    evidenceQuery.error instanceof ApiError && evidenceQuery.error.code === "EVIDENCE_UNAVAILABLE"
      ? evidenceQuery.error
      : null;

  const otherError =
    evidenceQuery.isError && !unavailableError ? evidenceQuery.error : null;

  const activeData =
    evidenceQuery.data && evidenceQuery.data.snapshotId === snapshotId ? evidenceQuery.data : null;

  const activeResolved = activeData
    ? resolveHighlightRange(activeData.range, highlightRange, activeData.text)
    : null;

  const showEditor = Boolean(
    snapshotId && evidenceId && activeData && !unavailableError && !otherError,
  );

  // Only dynamically import Monaco once readable evidence actually arrives.
  useEffect(() => {
    if (showEditor) {
      setEditorRequested(true);
    } else {
      setRangeError(null);
      setLiveSelection(null);
      window.__CODEMENTOR_MONACO_SELECTION__ = null;
    }
  }, [showEditor]);

  return (
    <section
      data-testid="source-panel"
      data-evidence-id={evidenceId ?? ""}
      data-selection-range={
        liveSelection
          ? `${liveSelection.startLineNumber}:${liveSelection.startColumn}-${liveSelection.endLineNumber}:${liveSelection.endColumn}`
          : ""
      }
      className="flex min-h-0 flex-1 flex-col bg-surface"
    >
      {/* Evidence Metadata Bar */}
      <div
        data-testid="source-header"
        className="border-b border-hairline bg-stage px-3 py-2 text-xs space-y-1"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="text-[11px] font-semibold tracking-wide text-muted">
            版本源码证据
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {commit && (
              <span data-testid="source-commit" className="font-mono text-[10px] cm-tabular text-accent">
                commit {commit.slice(0, 7)}
              </span>
            )}
            <button
              type="button"
              data-testid="source-word-wrap-btn"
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
            {onToggleExpand && (
              <button
                type="button"
                data-testid="source-expand-btn"
                aria-expanded={expanded}
                title={expanded ? "还原分栏（Esc）" : "全宽展开阅读"}
                onClick={onToggleExpand}
                className={`cm-pressable inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-2 py-0.5 font-sans text-[10px] font-medium ${
                  expanded
                    ? "border-accent-border bg-accent-tint text-accent"
                    : "border-hairline-strong bg-surface text-muted hover:text-ink"
                }`}
              >
                {expanded ? "还原" : "展开"}
              </button>
            )}
          </div>
        </div>

        {activeData ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span
              data-testid="source-path"
              className="truncate font-mono text-ink"
              title={activeData.path}
            >
              {activeData.path}
            </span>
            <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] cm-tabular">
              <span
                data-testid="source-range"
                data-is-excerpt={activeResolved?.isExcerpt ? "true" : "false"}
                className="rounded border border-accent-border bg-accent-tint px-1.5 py-0.5 text-accent"
              >
                {formatRange(activeResolved?.range ?? activeData.range)}
              </span>
              <span className="text-faint" title={activeData.contentHash}>
                sha256 {activeData.contentHash.slice(0, 8)}
              </span>
            </div>
          </div>
        ) : unavailableError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span data-testid="source-path" className="truncate font-mono text-warn">
              {unavailableError.body.path ?? evidenceLabel ?? "受限文件"}
            </span>
            {unavailableError.body.range && (
              <span
                data-testid="source-range"
                className="rounded border border-warn-border bg-warn-tint px-1.5 py-0.5 font-mono text-[10px] cm-tabular text-warn"
              >
                {formatRange(unavailableError.body.range)}
              </span>
            )}
          </div>
        ) : (
          <div className="text-[11px] text-faint">
            {evidenceLabel ? `正在加载 ${evidenceLabel}...` : "点击图节点、调用边或观察站点以打开对应版本源码"}
          </div>
        )}
      </div>

      {rangeError && (
        <div
          data-testid="evidence-range-error"
          className="border-b border-danger-border bg-danger-tint px-3 py-1.5 text-[11px] text-danger"
        >
          {rangeError}
        </div>
      )}

      {/* Editor Body / States */}
      <div className="relative min-h-0 flex-1 bg-surface">
        {(editorRequested || showEditor) && (
          <Suspense
            fallback={
              showEditor ? (
                <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
                  正在加载只读源码编辑器...
                </div>
              ) : null
            }
          >
            <LazySourceMonacoViewer
              snapshotId={snapshotId}
              evidenceId={evidenceId}
              data={showEditor ? activeData : null}
              highlightRange={highlightRange}
              visible={showEditor}
              onSelectionChange={setLiveSelection}
              onRangeError={setRangeError}
              onFirstVisibleSource={onFirstVisibleSource}
            />
          </Suspense>
        )}

        {!evidenceId && (
          <EmptyVernier
            title="未选中源码证据"
            subtitle="点击图节点查看声明，或点击调用边定位调用点源码。"
          />
        )}

        {evidenceId && evidenceQuery.isLoading && (
          <div className="flex h-full items-center justify-center p-6 text-xs text-muted">
            正在从本地快照读取只读源码...
          </div>
        )}

        {unavailableError && (
          <div
            data-testid="evidence-unavailable-banner"
            className="flex h-full flex-col items-center justify-center p-6 text-center space-y-2.5"
          >
            <span className="rounded-md border border-warn-border bg-warn-tint px-2.5 py-1 font-mono text-xs font-semibold text-warn">
              409 EVIDENCE_UNAVAILABLE
            </span>
            <p className="max-w-md text-xs text-ink">
              该文件触发敏感内容保护，未保存源码正文。
            </p>
            <div className="rounded-lg border border-hairline bg-stage px-3 py-2 text-left font-mono text-[11px] cm-tabular text-ink space-y-1">
              <div>
                <span className="text-faint">snapshot: </span>
                <span data-testid="unavailable-snapshot">
                  {unavailableError.body.snapshotId ?? snapshotId}
                </span>
              </div>
              <div>
                <span className="text-faint">path: </span>
                <span data-testid="unavailable-path">{unavailableError.body.path ?? "-"}</span>
              </div>
              {unavailableError.body.range && (
                <div>
                  <span className="text-faint">range: </span>
                  <span data-testid="unavailable-range">
                    {formatRange(unavailableError.body.range)}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {otherError && (
          <div
            data-testid="evidence-error-banner"
            className="flex h-full items-center justify-center p-6 text-xs text-danger"
          >
            读取源码证据失败：{otherError.message}
          </div>
        )}
      </div>
    </section>
  );
}
