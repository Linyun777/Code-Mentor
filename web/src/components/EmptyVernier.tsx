interface EmptyVernierProps {
  title: string;
  subtitle?: string;
}

/**
 * Minimal Dinggao empty-state fiducial ruler:
 * every 5th tick taller & brighter, faded at both ends,
 * single ice-blue -> cobalt center focus mark.
 */
export function EmptyVernier({ title, subtitle }: EmptyVernierProps) {
  const ticks = 30;
  const center = ticks / 2;

  return (
    <div className="flex h-full flex-col items-center justify-center p-8 text-center select-none">
      <div
        className="mb-4 flex w-44 items-center justify-between"
        aria-hidden="true"
      >
        {Array.from({ length: ticks + 1 }, (_, i) => {
          const t = i / ticks;
          const isCenter = i === center;
          const isMajor = i % 5 === 0;
          const edgeFade = Math.min(1, t / 0.22) * Math.min(1, (1 - t) / 0.22);
          const smoothFade = 0.14 + 0.86 * (edgeFade * edgeFade * (3 - 2 * edgeFade));
          const distCenter = Math.abs(i - center);

          return (
            <span
              key={i}
              className="rounded-full"
              style={{
                width: isCenter ? "2px" : isMajor ? "1.5px" : "1px",
                height: isCenter ? "18px" : isMajor ? "11px" : "6px",
                opacity: isCenter ? 1 : (isMajor ? 0.55 : 0.30) * smoothFade,
                background: isCenter
                  ? "linear-gradient(180deg, var(--accent-ice), var(--accent-cobalt))"
                  : distCenter <= 2
                    ? "var(--accent-ice)"
                    : "var(--ink-primary)",
                boxShadow: isCenter ? "0 0 10px var(--accent-tint-strong)" : undefined,
              }}
            />
          );
        })}
      </div>
      <div className="max-w-sm text-xs font-medium text-muted">{title}</div>
      {subtitle && <p className="mt-1 max-w-sm text-[11px] text-faint">{subtitle}</p>}
    </div>
  );
}
