import { useState } from "react";
import { clampLayoutValue } from "../app/layoutSizes";

export interface SplitHandleProps {
  testId: string;
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  /** +1: dragging right increases value (left pane); -1: dragging left increases value (right pane). */
  direction: 1 | -1;
  /** Optional measurement of actual rendered start value to prevent jump when flex-shrunk. */
  measureStart?: () => number | null;
  /** Optional converter from signed pixel delta to value delta (default 1:1 px). */
  deltaToValue?: (deltaPx: number) => number;
  onChange: (nextValue: number) => void;
  onReset: () => void;
  /** Responsive visibility class on non-desktop viewports. */
  responsiveClass?: string;
  /** Render positioned along the left edge of a floating overlay panel. */
  overlayEdge?: boolean;
}

export function SplitHandle({
  testId,
  ariaLabel,
  value,
  min,
  max,
  direction,
  measureStart,
  deltaToValue,
  onChange,
  onReset,
  responsiveClass = "hidden lg:flex",
  overlayEdge = false,
}: SplitHandleProps) {
  const [dragging, setDragging] = useState(false);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);

    const startX = event.clientX;
    const measured = measureStart?.();
    const startVal =
      typeof measured === "number" && Number.isFinite(measured) ? measured : value;

    setDragging(true);
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: PointerEvent) => {
      const signedPx = (ev.clientX - startX) * direction;
      const delta = deltaToValue ? deltaToValue(signedPx) : signedPx;
      onChange(clampLayoutValue(startVal + delta, min, max));
    };

    const cleanup = () => {
      setDragging(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      onChange(clampLayoutValue(value + step * direction, min, max));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      onChange(clampLayoutValue(value - step * direction, min, max));
    } else if (event.key === "Home") {
      event.preventDefault();
      onReset();
    }
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      data-testid={testId}
      data-dragging={dragging ? "true" : "false"}
      title={`${ariaLabel} · 双击复位`}
      onPointerDown={handlePointerDown}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
      className={`group z-20 shrink-0 select-none items-center justify-center focus:outline-none ${responsiveClass} ${
        overlayEdge
          ? "absolute inset-y-0 left-0 w-[1px] bg-transparent"
          : "relative w-[1px] bg-hairline"
      }`}
    >
      {/* Generous 9px hit zone centered over the 1px hairline */}
      <div
        aria-hidden="true"
        className="absolute inset-y-0 -left-[4px] -right-[4px] cursor-col-resize"
      />
      {/* Optical hairline rail + subtle center grip visible on hover / active drag */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 transition-all duration-150 ${
          dragging
            ? "w-[2px] bg-accent opacity-100"
            : "w-[2px] bg-accent-border opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none relative h-8 w-[3px] rounded-full transition-all duration-150 ${
          dragging
            ? "bg-accent opacity-100 scale-y-110"
            : "bg-accent opacity-0 group-hover:opacity-75 group-focus-visible:opacity-90"
        }`}
      />
    </div>
  );
}
