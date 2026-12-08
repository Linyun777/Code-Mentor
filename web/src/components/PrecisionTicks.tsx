interface PrecisionTicksProps {
  /** 0..1 fraction */
  progress: number;
  ticks?: number;
  className?: string;
}

/**
 * Rhythmic monochrome vernier bar obeying Dinggao cadence:
 * every 5th tick taller & brighter, smoothly faded at both ends,
 * single ice-blue -> cobalt focal highlight strictly at the active tip.
 */
export function PrecisionTicks({ progress, ticks = 30, className = "" }: PrecisionTicksProps) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  const items = Array.from({ length: ticks + 1 }, (_, i) => i);

  return (
    <div
      className={`flex h-3.5 w-full items-center justify-between select-none ${className}`}
      aria-hidden="true"
    >
      {items.map((i) => {
        const t = i / ticks;
        const isMajor = i % 5 === 0;
        const endFade = Math.min(1, t / 0.14) * Math.min(1, (1 - t) / 0.14);
        const shapedFade = 0.24 + 0.76 * (endFade * endFade * (3 - 2 * endFade));
        const distToTip = Math.abs(t - clamped);
        const isTip = distToTip <= 0.55 / ticks;
        const isPassed = t <= clamped + 0.001;

        return (
          <span
            key={i}
            style={{
              height: isMajor ? "11px" : "6px",
              width: isTip ? "2px" : isMajor ? "1.5px" : "1px",
              opacity: isTip ? 1 : (isPassed ? 0.72 : 0.28) * shapedFade,
              backgroundColor: isTip
                ? "var(--accent-cobalt)"
                : isPassed && distToTip < 0.16
                  ? "var(--accent-ice)"
                  : "var(--ink-primary)",
              transition: "background-color 220ms var(--ease-out), opacity 220ms var(--ease-out)",
            }}
            className="rounded-full"
          />
        );
      })}
    </div>
  );
}
