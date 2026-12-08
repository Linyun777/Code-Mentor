export interface WorkbenchLayoutSizes {
  exploreLeft: number;
  exploreRight: number;
  changesLeft: number;
  changesImpactPct: number;
  sideSlot: number;
}

export const LAYOUT_BOUNDS = {
  exploreLeft: { default: 292, min: 210, max: 520 },
  exploreRight: { default: 444, min: 280, max: 860 },
  changesLeft: { default: 296, min: 220, max: 520 },
  changesImpactPct: { default: 44, min: 22, max: 76 },
  sideSlot: { default: 388, min: 300, max: 760 },
} as const;

export const DEFAULT_LAYOUT_SIZES: WorkbenchLayoutSizes = {
  exploreLeft: LAYOUT_BOUNDS.exploreLeft.default,
  exploreRight: LAYOUT_BOUNDS.exploreRight.default,
  changesLeft: LAYOUT_BOUNDS.changesLeft.default,
  changesImpactPct: LAYOUT_BOUNDS.changesImpactPct.default,
  sideSlot: LAYOUT_BOUNDS.sideSlot.default,
};

const STORAGE_KEY = "codementor.layout.v1";

export function clampLayoutValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.round(Math.max(min, Math.min(max, value)));
}

export function readLayoutSizes(): WorkbenchLayoutSizes {
  if (typeof window === "undefined") return { ...DEFAULT_LAYOUT_SIZES };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LAYOUT_SIZES };
    const parsed = JSON.parse(raw) as Partial<Record<keyof WorkbenchLayoutSizes, unknown>>;
    return {
      exploreLeft:
        typeof parsed.exploreLeft === "number"
          ? clampLayoutValue(parsed.exploreLeft, LAYOUT_BOUNDS.exploreLeft.min, LAYOUT_BOUNDS.exploreLeft.max)
          : LAYOUT_BOUNDS.exploreLeft.default,
      exploreRight:
        typeof parsed.exploreRight === "number"
          ? clampLayoutValue(parsed.exploreRight, LAYOUT_BOUNDS.exploreRight.min, LAYOUT_BOUNDS.exploreRight.max)
          : LAYOUT_BOUNDS.exploreRight.default,
      changesLeft:
        typeof parsed.changesLeft === "number"
          ? clampLayoutValue(parsed.changesLeft, LAYOUT_BOUNDS.changesLeft.min, LAYOUT_BOUNDS.changesLeft.max)
          : LAYOUT_BOUNDS.changesLeft.default,
      changesImpactPct:
        typeof parsed.changesImpactPct === "number"
          ? clampLayoutValue(
              parsed.changesImpactPct,
              LAYOUT_BOUNDS.changesImpactPct.min,
              LAYOUT_BOUNDS.changesImpactPct.max,
            )
          : LAYOUT_BOUNDS.changesImpactPct.default,
      sideSlot:
        typeof parsed.sideSlot === "number"
          ? clampLayoutValue(parsed.sideSlot, LAYOUT_BOUNDS.sideSlot.min, LAYOUT_BOUNDS.sideSlot.max)
          : LAYOUT_BOUNDS.sideSlot.default,
    };
  } catch {
    return { ...DEFAULT_LAYOUT_SIZES };
  }
}

export function writeLayoutSizes(sizes: WorkbenchLayoutSizes): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}
