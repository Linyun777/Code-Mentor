import { useCallback, useSyncExternalStore } from "react";

export type StageTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "codementor.theme";

const listeners = new Set<() => void>();
let currentTheme: StageTheme | null = null;

export function normalizeStageTheme(raw: string | null | undefined): StageTheme {
  return raw === "dark" ? "dark" : "light";
}

export function monacoThemeForStage(theme: StageTheme): "codementor-light" | "codementor-dark" {
  return theme === "dark" ? "codementor-dark" : "codementor-light";
}

export function readStoredStageTheme(storage?: Pick<Storage, "getItem"> | null): StageTheme {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return "light";
  try {
    return normalizeStageTheme(store.getItem(THEME_STORAGE_KEY));
  } catch {
    return "light";
  }
}

export function applyStageTheme(
  theme: StageTheme,
  doc?: Pick<Document, "documentElement"> | null,
  storage?: Pick<Storage, "setItem"> | null,
): StageTheme {
  currentTheme = theme;
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (targetDoc?.documentElement) {
    targetDoc.documentElement.dataset.theme = theme;
  }
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (store) {
    try {
      store.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage quota / private mode
    }
  }
  for (const listener of listeners) {
    listener();
  }
  return theme;
}

export function getStageThemeSnapshot(): StageTheme {
  if (currentTheme !== null) return currentTheme;
  if (typeof document !== "undefined" && document.documentElement?.dataset?.theme) {
    currentTheme = normalizeStageTheme(document.documentElement.dataset.theme);
    return currentTheme;
  }
  currentTheme = readStoredStageTheme();
  return currentTheme;
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useStageTheme(): readonly [
  StageTheme,
  () => void,
  (next: StageTheme) => void,
] {
  const theme = useSyncExternalStore<StageTheme>(
    subscribeTheme,
    getStageThemeSnapshot,
    () => "light",
  );
  const setTheme = useCallback((next: StageTheme) => {
    applyStageTheme(next);
  }, []);
  const toggleTheme = useCallback(() => {
    applyStageTheme(getStageThemeSnapshot() === "dark" ? "light" : "dark");
  }, []);
  return [theme, toggleTheme, setTheme] as const;
}
