import { useSyncExternalStore } from "react";

export type DiffViewMode = "inline" | "side-by-side";

export interface ReaderPrefs {
  wordWrap: boolean;
  diffViewMode: DiffViewMode;
  hideUnchangedRegions: boolean;
}

export const READER_PREFS_STORAGE_KEY = "codementor.readerPrefs.v1";

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  wordWrap: true,
  diffViewMode: "inline",
  hideUnchangedRegions: false,
};

const listeners = new Set<() => void>();
let currentPrefs: ReaderPrefs | null = null;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function normalizeReaderPrefs(raw: unknown): ReaderPrefs {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return { ...DEFAULT_READER_PREFS };
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  if (!obj) {
    return { ...DEFAULT_READER_PREFS };
  }

  return {
    wordWrap: typeof obj.wordWrap === "boolean" ? obj.wordWrap : DEFAULT_READER_PREFS.wordWrap,
    diffViewMode:
      obj.diffViewMode === "side-by-side" || obj.diffViewMode === "inline"
        ? obj.diffViewMode
        : DEFAULT_READER_PREFS.diffViewMode,
    hideUnchangedRegions:
      typeof obj.hideUnchangedRegions === "boolean"
        ? obj.hideUnchangedRegions
        : DEFAULT_READER_PREFS.hideUnchangedRegions,
  };
}

export function readStoredReaderPrefs(storage?: Pick<Storage, "getItem"> | null): ReaderPrefs {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return { ...DEFAULT_READER_PREFS };
  try {
    return normalizeReaderPrefs(store.getItem(READER_PREFS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_READER_PREFS };
  }
}

export function writeStoredReaderPrefs(
  next: ReaderPrefs,
  storage?: Pick<Storage, "setItem"> | null,
): ReaderPrefs {
  const normalized = normalizeReaderPrefs(next);
  currentPrefs = normalized;
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (store) {
    try {
      store.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota / private mode errors.
    }
  }
  notifyListeners();
  return normalized;
}

export function getReaderPrefsSnapshot(): ReaderPrefs {
  if (currentPrefs === null) {
    currentPrefs = readStoredReaderPrefs();
  }
  return currentPrefs;
}

export function updateReaderPrefs(
  patch: Partial<ReaderPrefs>,
  storage?: Pick<Storage, "setItem"> | null,
): ReaderPrefs {
  const prev = getReaderPrefsSnapshot();
  const next = normalizeReaderPrefs({ ...prev, ...patch });
  if (
    prev.wordWrap === next.wordWrap &&
    prev.diffViewMode === next.diffViewMode &&
    prev.hideUnchangedRegions === next.hideUnchangedRegions
  ) {
    return prev;
  }
  return writeStoredReaderPrefs(next, storage);
}

export function toggleWordWrap(storage?: Pick<Storage, "setItem"> | null): ReaderPrefs {
  return updateReaderPrefs({ wordWrap: !getReaderPrefsSnapshot().wordWrap }, storage);
}

export function setDiffViewMode(
  diffViewMode: DiffViewMode,
  storage?: Pick<Storage, "setItem"> | null,
): ReaderPrefs {
  return updateReaderPrefs({ diffViewMode }, storage);
}

export function toggleHideUnchangedRegions(storage?: Pick<Storage, "setItem"> | null): ReaderPrefs {
  return updateReaderPrefs(
    { hideUnchangedRegions: !getReaderPrefsSnapshot().hideUnchangedRegions },
    storage,
  );
}

function subscribeReaderPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const handleToggleWordWrap = (): void => {
  toggleWordWrap();
};

const handleSetDiffViewMode = (mode: DiffViewMode): void => {
  setDiffViewMode(mode);
};

const handleToggleHideUnchangedRegions = (): void => {
  toggleHideUnchangedRegions();
};

export function useReaderPrefs(): {
  prefs: ReaderPrefs;
  toggleWordWrap: () => void;
  setDiffViewMode: (mode: DiffViewMode) => void;
  toggleHideUnchangedRegions: () => void;
} {
  const prefs = useSyncExternalStore<ReaderPrefs>(
    subscribeReaderPrefs,
    getReaderPrefsSnapshot,
    () => DEFAULT_READER_PREFS,
  );
  return {
    prefs,
    toggleWordWrap: handleToggleWordWrap,
    setDiffViewMode: handleSetDiffViewMode,
    toggleHideUnchangedRegions: handleToggleHideUnchangedRegions,
  };
}
