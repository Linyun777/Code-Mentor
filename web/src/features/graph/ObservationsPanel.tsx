import { useMemo, useState } from "react";
import type { EdgeKind, GraphNode, LocatedObservation, SymbolItem } from "../../api/types";
import { useSymbolObservationsQuery } from "../../api/queries";

const ALL_OBS_KINDS: EdgeKind[] = ["call", "construct", "render", "callback", "import", "reexport"];

interface ObservationsPanelProps {
  snapshotId: string | null;
  symbol: GraphNode | SymbolItem | null;
  open: boolean;
  selectedEvidenceId: string | null;
  onClose: () => void;
  onOpenEvidence: (evidenceId: string, label: string) => void;
  onRefocusSymbol: (symbol: SymbolItem) => void;
}

export function ObservationsPanel({
  snapshotId,
  symbol,
  open,
  selectedEvidenceId,
  onClose,
  onOpenEvidence,
  onRefocusSymbol,
}: ObservationsPanelProps) {
  const [kinds, setKinds] = useState<EdgeKind[]>([]);
  const query = useSymbolObservationsQuery(
    snapshotId,
    symbol?.id ?? null,
    kinds,
    open && Boolean(snapshotId && symbol),
  );

  const items = useMemo<LocatedObservation[]>(
    () => query.data?.pages.flatMap((page) => page.items) ?? [],
    [query.data],
  );

  const referencedMap = useMemo(() => {
    const map = new Map<string, SymbolItem>();
    for (const page of query.data?.pages ?? []) {
      for (const ref of page.referencedSymbols) {
        map.set(ref.id, ref);
      }
    }
    return map;
  }, [query.data]);

  if (!open || !symbol || !snapshotId) return null;

  const toggleKind = (kind: EdgeKind) => {
    setKinds((prev) =>
      prev.includes(kind) ? prev.filter((item) => item !== kind) : [...prev, kind],
    );
  };

  return (
    <section
      data-testid="observations-panel"
      data-symbol-id={symbol.id}
      className="cm-panel-enter flex max-h-[52%] min-h-[180px] flex-col border-t border-hairline bg-surface"
    >
      <div className="flex items-center justify-between gap-2 border-b border-hairline bg-stage px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden="true" />
            <span className="text-[11px] font-semibold tracking-wide text-warn">
              未解析与冲突观察
            </span>
            <span className="truncate font-mono text-xs font-medium text-ink">{symbol.label}</span>
          </div>
          <p className="text-[10px] text-muted">
            仅展示该源符号的非确定/冲突站点（包含跨包筛选外与外部调用，不计作确定边）。
          </p>
        </div>
        <button
          type="button"
          data-testid="close-observations-btn"
          onClick={onClose}
          className="cm-pressable shrink-0 rounded-md border border-hairline-strong bg-surface px-2 py-0.5 text-[11px] text-muted hover:text-ink"
        >
          关闭
        </button>
      </div>

      {/* Kinds Filter */}
      <div className="flex flex-wrap items-center gap-1 border-b border-hairline px-3 py-1.5">
        <button
          type="button"
          onClick={() => setKinds([])}
          className={`cm-pressable rounded-md border px-1.5 py-0.5 text-[10px] ${
            kinds.length === 0
              ? "border-accent-border bg-accent-tint text-accent font-medium"
              : "border-hairline bg-stage text-muted hover:text-ink"
          }`}
        >
          全部类型
        </button>
        {ALL_OBS_KINDS.map((kind) => {
          const active = kinds.includes(kind);
          return (
            <button
              key={kind}
              type="button"
              onClick={() => toggleKind(kind)}
              className={`cm-pressable rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
                active
                  ? "border-accent-border bg-accent-tint text-accent font-medium"
                  : "border-hairline bg-stage text-faint hover:text-ink"
              }`}
            >
              {kind}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2.5 space-y-2">
        {query.isLoading ? (
          <div className="p-3 text-xs text-muted">正在加载观察...</div>
        ) : query.isError ? (
          <div className="p-3 text-xs text-danger">加载观察失败：{query.error.message}</div>
        ) : items.length === 0 ? (
          <div data-testid="observations-empty" className="p-3 text-xs text-faint">
            该符号在当前筛选下无未解析或冲突站点。
          </div>
        ) : (
          <>
            {items.map((obs) => {
              const isConflict = obs.reason === "conflict";
              const isSelected = Boolean(obs.siteEvidenceId && obs.siteEvidenceId === selectedEvidenceId);
              return (
                <div
                  key={obs.siteId}
                  data-testid="observation-item"
                  data-site-id={obs.siteId}
                  data-site-line={obs.siteLine}
                  data-reason={obs.reason}
                  data-resolution={obs.resolution}
                  className={`rounded-lg border p-2.5 text-[11px] space-y-1.5 ${
                    isSelected
                      ? "border-accent bg-accent-tint"
                      : isConflict
                        ? "border-warn-border bg-warn-tint"
                        : "border-hairline bg-stage"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                          isConflict
                            ? "border-warn-border bg-surface text-warn"
                            : obs.resolution === "possible_implementation"
                              ? "border-accent-border bg-surface text-accent"
                              : "border-hairline bg-surface text-muted"
                        }`}
                      >
                        {isConflict ? "conflict" : obs.resolution}
                      </span>
                      <span className="font-mono text-[10px] text-muted">{obs.kind}</span>
                      <span className="font-mono text-[10px] text-faint">({obs.reason})</span>
                    </div>
                    {obs.siteEvidenceId && (
                      <button
                        type="button"
                        data-testid="obs-open-site-btn"
                        data-site-line={obs.siteLine}
                        onClick={() =>
                          onOpenEvidence(obs.siteEvidenceId!, `${obs.sitePath}:${obs.siteLine}`)
                        }
                        className="cm-pressable shrink-0 rounded-md border border-accent-border bg-surface px-2 py-0.5 font-mono text-[10px] cm-tabular text-accent hover:bg-accent-tint"
                      >
                        {obs.sitePath.split("/").at(-1)}:{obs.siteLine}
                      </button>
                    )}
                  </div>

                  {(obs.externalPackage || obs.declarationLabel) && (
                    <div className="font-mono text-[10px] text-muted">
                      外部目标：{obs.externalPackage ?? "unknown"} · {obs.declarationLabel ?? "-"}
                    </div>
                  )}

                  {/* Referenced Candidates */}
                  {obs.candidateSymbolIds.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[10px] text-muted cm-tabular">
                        候选符号 ({obs.candidateSymbolIds.length})：
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {obs.candidateSymbolIds.map((cid) => {
                          const ref = referencedMap.get(cid);
                          if (!ref) {
                            return (
                              <span
                                key={cid}
                                className="rounded border border-hairline bg-surface px-1.5 py-0.5 font-mono text-[10px] text-faint"
                              >
                                {cid.slice(0, 10)}
                              </span>
                            );
                          }
                          return (
                            <span
                              key={cid}
                              className="inline-flex items-center gap-1.5 rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink"
                            >
                              <span>{ref.label}</span>
                              {ref.declEvidenceId && (
                                <button
                                  type="button"
                                  data-testid="obs-open-candidate-btn"
                                  onClick={() =>
                                    onOpenEvidence(
                                      ref.declEvidenceId!,
                                      `${ref.path}:${ref.declRange.startLineNumber}`,
                                    )
                                  }
                                  className="text-accent hover:underline"
                                >
                                  源码
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onRefocusSymbol(ref)}
                                className="text-muted hover:text-ink hover:underline"
                              >
                                聚焦
                              </button>
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Per-Program Breakdown (especially critical for conflicts) */}
                  {obs.programObservations.length > 0 && (
                    <details open={isConflict} className="rounded-md border border-hairline bg-surface">
                      <summary className="cursor-pointer px-2 py-1 text-[10px] font-medium text-muted select-none cm-tabular">
                        逐 Program 观察 ({obs.programObservations.length})
                      </summary>
                      <ul
                        data-testid="obs-program-list"
                        className="divide-y divide-hairline px-2 pb-1.5"
                      >
                        {obs.programObservations.map((po) => {
                          const targetRef = po.targetId ? referencedMap.get(po.targetId) : undefined;
                          return (
                            <li
                              key={po.programId}
                              data-testid="obs-program-row"
                              className="py-1 font-mono text-[10px] text-ink flex flex-wrap items-center justify-between gap-1.5"
                            >
                              <span className="text-faint">{po.programId}</span>
                              <span className="text-warn">
                                {po.resolution}
                                {targetRef
                                  ? ` -> ${targetRef.label}`
                                  : po.externalPackage
                                    ? ` -> ${po.externalPackage}:${po.declarationLabel ?? ""}`
                                    : po.reason
                                      ? ` (${po.reason})`
                                      : ""}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  )}
                </div>
              );
            })}

            {query.hasNextPage && (
              <button
                type="button"
                data-testid="obs-load-more"
                disabled={query.isFetchingNextPage}
                onClick={() => query.fetchNextPage()}
                className="cm-pressable w-full rounded-md border border-hairline-strong bg-stage py-1.5 text-[11px] text-ink hover:bg-subtle disabled:opacity-45"
              >
                {query.isFetchingNextPage ? "加载中..." : "加载更多观察"}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
