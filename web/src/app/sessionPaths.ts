import type { InvestigationLaunchTarget } from "../features/investigation/investigationModel";

const PATH_PREFIX = "codementor:repoPath:";
const ACTIVE_RUN_KEY = "codementor:activeRun";
const INVESTIGATION_RUN_KEY = "codementor:investigationRun";

export interface SavedActiveRun {
  runId: string;
  repoId: string;
}

/** Persists only runId/repoId/target metadata across page reloads (never previewId or scopeDigest). */
export interface SavedInvestigationRun {
  runId: string;
  repoId: string;
  target: InvestigationLaunchTarget;
}

export function saveSessionRepoPath(repoId: string, absPath: string): void {
  try {
    window.sessionStorage.setItem(PATH_PREFIX + repoId, absPath);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readSessionRepoPath(repoId: string | null): string | null {
  if (!repoId) return null;
  try {
    return window.sessionStorage.getItem(PATH_PREFIX + repoId);
  } catch {
    return null;
  }
}

export function saveSessionActiveRun(run: SavedActiveRun | null): void {
  try {
    if (!run) {
      window.sessionStorage.removeItem(ACTIVE_RUN_KEY);
      return;
    }
    window.sessionStorage.setItem(ACTIVE_RUN_KEY, JSON.stringify(run));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readSessionActiveRun(): SavedActiveRun | null {
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_RUN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedActiveRun>;
    if (typeof parsed.runId === "string" && typeof parsed.repoId === "string") {
      return { runId: parsed.runId, repoId: parsed.repoId };
    }
  } catch {
    // Ignore malformed values.
  }
  return null;
}

export function saveSessionInvestigationRun(run: SavedInvestigationRun | null): void {
  try {
    if (!run) {
      window.sessionStorage.removeItem(INVESTIGATION_RUN_KEY);
      return;
    }
    window.sessionStorage.setItem(INVESTIGATION_RUN_KEY, JSON.stringify(run));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readSessionInvestigationRun(): SavedInvestigationRun | null {
  try {
    const raw = window.sessionStorage.getItem(INVESTIGATION_RUN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedInvestigationRun>;
    if (
      typeof parsed.runId === "string" &&
      typeof parsed.repoId === "string" &&
      parsed.target &&
      typeof parsed.target === "object" &&
      typeof parsed.target.targetKey === "string"
    ) {
      return {
        runId: parsed.runId,
        repoId: parsed.repoId,
        target: parsed.target,
      };
    }
  } catch {
    // Ignore malformed values.
  }
  return null;
}
