import type { GraphDepth } from "../api/types.ts";

export type WorkbenchMode = "explore" | "changes";

export interface UrlSelection {
  mode: WorkbenchMode;
  repoId: string | null;
  snapshotId: string | null;
  symbolId: string | null;
  depth: GraphDepth;
  includeTests: boolean;
  base: string | null;
  head: string | null;
  changeId: string | null;
}

export function parseGraphDepth(raw: string | null): GraphDepth {
  if (raw === "2") return 2;
  if (raw === "3") return 3;
  return 1;
}

export function parseUrlSelection(search: string): UrlSelection {
  const params = new URLSearchParams(search);
  const rawMode = params.get("mode");
  const mode: WorkbenchMode = rawMode === "changes" ? "changes" : "explore";
  const rawIncludeTests = params.get("includeTests");
  return {
    mode,
    repoId: params.get("repoId") || null,
    snapshotId: params.get("snapshotId") || null,
    symbolId: params.get("symbolId") || null,
    depth: parseGraphDepth(params.get("depth")),
    includeTests: rawIncludeTests === "1" || rawIncludeTests === "true",
    base: params.get("base") || null,
    head: params.get("head") || null,
    changeId: params.get("changeId") || null,
  };
}

export function formatUrlSelection(next: UrlSelection): string {
  const params = new URLSearchParams();
  if (next.mode === "changes") {
    params.set("mode", "changes");
    if (next.repoId) params.set("repoId", next.repoId);
    if (next.base) params.set("base", next.base);
    if (next.head) params.set("head", next.head);
    if (next.changeId) params.set("changeId", next.changeId);
  } else {
    if (next.repoId) params.set("repoId", next.repoId);
    if (next.snapshotId) params.set("snapshotId", next.snapshotId);
    if (next.symbolId) params.set("symbolId", next.symbolId);
    if (next.depth !== 1) params.set("depth", String(next.depth));
    if (next.includeTests) params.set("includeTests", "1");
  }
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

export function readUrlSelection(): UrlSelection {
  return parseUrlSelection(window.location.search);
}

export function writeUrlSelection(next: UrlSelection): void {
  const target = formatUrlSelection(next);
  const current = window.location.pathname + window.location.search;
  if (current !== target) {
    window.history.replaceState(null, "", target);
  }
}
