import { useEffect, useState } from "react";
import type { PackageView, SymbolKind, SymbolView } from "../../api/types";
import { useSymbolsQuery } from "../../api/queries";

const SYMBOL_KINDS: SymbolKind[] = [
  "function",
  "method",
  "class",
  "constructor",
  "interface",
  "type",
  "enum",
  "variable",
  "property",
  "module",
  "namespace",
  "anonymous_callback",
];

interface SymbolPanelProps {
  snapshotId: string | null;
  packages: PackageView[];
  selectedSymbolId: string | null;
  includeTests: boolean;
  onToggleIncludeTests: (next: boolean) => void;
  onSelectSymbol: (symbol: SymbolView) => void;
}

export function SymbolPanel({
  snapshotId,
  packages,
  selectedSymbolId,
  includeTests,
  onToggleIncludeTests,
  onSelectSymbol,
}: SymbolPanelProps) {
  const [queryInput, setQueryInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [packageId, setPackageId] = useState<string | null>(null);
  const [kind, setKind] = useState<SymbolKind | null>(null);
  const [ignoreCase, setIgnoreCase] = useState(true);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryInput.trim()), 150);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  // Reset package filter if snapshot changes and old package doesn't exist.
  useEffect(() => {
    if (packageId && !packages.some((pkg) => pkg.packageId === packageId)) {
      setPackageId(null);
    }
  }, [packages, packageId]);

  const symbolsQuery = useSymbolsQuery(snapshotId, {
    q: debouncedQuery,
    packageId,
    kind,
    ignoreCase,
    includeTests,
  });

  const items = symbolsQuery.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-stage">
      <div className="border-b border-hairline p-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold tracking-wide text-muted">
            符号导航
          </span>
          <label className="flex items-center gap-1.5 text-[11px] text-muted cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="symbol-ignore-case"
              checked={ignoreCase}
              onChange={(e) => setIgnoreCase(e.target.checked)}
              className="cm-checkbox"
            />
            忽略大小写
          </label>
        </div>

        <input
          type="search"
          data-testid="symbol-search-input"
          aria-label="搜索符号名称"
          placeholder={snapshotId ? "搜索函数、类、方法..." : "请先选择或导入仓库"}
          disabled={!snapshotId}
          value={queryInput}
          onChange={(e) => setQueryInput(e.target.value)}
          className="w-full rounded-md border border-hairline-strong bg-surface px-2.5 py-1.5 text-xs text-ink placeholder:text-faint focus:border-accent focus:outline-none disabled:opacity-45"
        />

        <div className="grid grid-cols-2 gap-1.5">
          <select
            aria-label="按包筛选"
            data-testid="symbol-package-filter"
            disabled={!snapshotId}
            value={packageId ?? ""}
            onChange={(e) => setPackageId(e.target.value || null)}
            className="cm-select min-w-0 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none disabled:opacity-45"
          >
            <option value="">全部包 ({packages.length})</option>
            {packages.map((pkg) => (
              <option key={pkg.packageId} value={pkg.packageId}>
                {pkg.packageId}
              </option>
            ))}
          </select>

          <select
            aria-label="按类型筛选"
            data-testid="symbol-kind-filter"
            disabled={!snapshotId}
            value={kind ?? ""}
            onChange={(e) => setKind((e.target.value as SymbolKind) || null)}
            className="cm-select min-w-0 rounded-md border border-hairline-strong bg-surface px-2 py-1 text-[11px] text-ink focus:border-accent focus:outline-none disabled:opacity-45"
          >
            <option value="">默认（不含回调）</option>
            {SYMBOL_KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </div>

        <label className="flex w-fit items-center gap-1.5 text-[11px] text-muted hover:text-ink cursor-pointer select-none">
          <input
            type="checkbox"
            data-testid="symbol-include-tests"
            aria-label="显示测试代码"
            checked={includeTests}
            onChange={(e) => onToggleIncludeTests(e.target.checked)}
            className="cm-checkbox"
          />
          显示测试代码
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {!snapshotId ? (
          <div className="p-4 text-xs text-faint">选择或导入干净的 Git 仓库后，在此搜索并聚焦符号。</div>
        ) : symbolsQuery.isLoading ? (
          <div className="p-4 text-xs text-muted">正在查询符号...</div>
        ) : symbolsQuery.isError ? (
          <div className="p-4 text-xs text-danger">
            查询失败：{symbolsQuery.error.message}
          </div>
        ) : items.length === 0 ? (
          <div data-testid="symbol-empty" className="p-4 text-xs text-muted space-y-2">
            <p>{includeTests ? "未找到匹配的符号。" : "未找到匹配的符号（当前已隐藏测试代码）。"}</p>
            {(queryInput.trim() || packageId || kind) && (
              <button
                type="button"
                data-testid="symbol-clear-filters-btn"
                onClick={() => {
                  setQueryInput("");
                  setDebouncedQuery("");
                  setPackageId(null);
                  setKind(null);
                }}
                className="cm-pressable rounded-md border border-hairline-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-subtle"
              >
                清空筛选
              </button>
            )}
          </div>
        ) : (
          <ul data-testid="symbol-list" className="divide-y divide-hairline">
            {items.map((symbol) => {
              const active = symbol.id === selectedSymbolId;
              return (
                <li key={symbol.id}>
                  <button
                    type="button"
                    data-testid="symbol-item"
                    data-symbol-id={symbol.id}
                    data-symbol-name={symbol.name}
                    data-symbol-package={symbol.packageId ?? ""}
                    onClick={() => onSelectSymbol(symbol)}
                    className={`w-full px-3 py-2 text-left focus:outline-none ${
                      active
                        ? "bg-accent-tint text-ink"
                        : "text-ink hover:bg-subtle"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {active && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                            aria-hidden="true"
                          />
                        )}
                        <span
                          className={`truncate font-mono text-xs ${
                            active ? "font-semibold text-accent" : "font-medium text-ink"
                          }`}
                        >
                          {symbol.label}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-faint">
                        {symbol.kind}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 text-[10px] text-muted">
                      <span className="truncate font-mono cm-tabular">
                        {symbol.path}:{symbol.declRange.startLineNumber}
                      </span>
                      {symbol.packageId && (
                        <span className="shrink-0 truncate max-w-[120px] font-mono text-faint">
                          {symbol.packageId}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {symbolsQuery.hasNextPage && (
          <div className="p-2.5 border-t border-hairline">
            <button
              type="button"
              data-testid="symbol-load-more"
              disabled={symbolsQuery.isFetchingNextPage}
              onClick={() => symbolsQuery.fetchNextPage()}
              className="cm-pressable w-full rounded-md border border-hairline-strong bg-surface py-1.5 text-xs text-ink hover:bg-subtle disabled:opacity-45"
            >
              {symbolsQuery.isFetchingNextPage ? "加载中..." : "加载更多符号"}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
