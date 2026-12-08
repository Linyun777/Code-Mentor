import { BaseEdge, EdgeLabelRenderer, type Edge, type EdgeProps } from "@xyflow/react";
import { useId } from "react";
import type { GraphEdge } from "../../api/types";
import { useStageTheme } from "../../app/theme";

export interface SiteEdgeData extends Record<string, unknown> {
  site: GraphEdge;
  isSelfLoop: boolean;
  curveOffset: number;
  parallelTotal: number;
  isSelected: boolean;
  isDimmed?: boolean;
  onSelectEdge: (edge: GraphEdge) => void;
}

export type SiteFlowEdge = Edge<SiteEdgeData, "siteEdge">;

export function CustomEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
  data,
}: EdgeProps<SiteFlowEdge>) {
  const [stageTheme] = useStageTheme();
  const rawGradId = useId();
  if (!data) return null;
  const { site, isSelfLoop, curveOffset, isSelected, isDimmed = false, onSelectEdge } = data;
  const gradId = `cm-eg-${rawGradId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const useGradient =
    isSelected && !isSelfLoop && (Math.abs(targetX - sourceX) > 1 || Math.abs(targetY - sourceY) > 1);

  let path = "";
  let labelX = 0;
  let labelY = 0;

  if (isSelfLoop) {
    const loopHeight = 56 + curveOffset;
    const spread = 60 + curveOffset * 0.4;
    const c1x = sourceX + spread;
    const c1y = sourceY - loopHeight;
    const c2x = targetX - spread;
    const c2y = targetY - loopHeight;
    path = `M ${sourceX} ${sourceY} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${targetX} ${targetY}`;
    labelX = (sourceX + targetX) / 2;
    labelY = Math.min(sourceY, targetY) - loopHeight * 0.78;
  } else {
    const dx = targetX - sourceX;
    const dy = targetY - sourceY;
    const len = Math.hypot(dx, dy) || 1;
    // Canonical screen-space normal guarantees bidirectional 2-cycles & parallel edges never collide.
    const nx = dx > 0 || (dx === 0 && dy >= 0) ? -dy / len : dy / len;
    const ny = dx > 0 || (dx === 0 && dy >= 0) ? dx / len : -dx / len;
    const cx = (sourceX + targetX) / 2 + nx * curveOffset;
    const cy = (sourceY + targetY) / 2 + ny * curveOffset;
    path = `M ${sourceX} ${sourceY} Q ${cx} ${cy} ${targetX} ${targetY}`;
    labelX = 0.25 * sourceX + 0.5 * cx + 0.25 * targetX;
    labelY = 0.25 * sourceY + 0.5 * cy + 0.25 * targetY;
  }

  return (
    <>
      {useGradient && (
        <defs>
          <linearGradient
            id={gradId}
            gradientUnits="userSpaceOnUse"
            x1={sourceX}
            y1={sourceY}
            x2={targetX}
            y2={targetY}
          >
            <stop offset="0%" stopColor={stageTheme === "light" ? "#7CC4FA" : "#93D5FF"} />
            <stop offset="100%" stopColor={stageTheme === "light" ? "#1D4ED8" : "#3B82F6"} />
          </linearGradient>
        </defs>
      )}
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        interactionWidth={18}
        style={{
          stroke: isSelected
            ? useGradient
              ? `url(#${gradId})`
              : "var(--accent-cobalt)"
            : "var(--ink-tertiary)",
          strokeOpacity: isSelected ? 1 : isDimmed ? 0.28 : 0.72,
          strokeWidth: isSelected ? 2.3 : 1.4,
          transition: "stroke-opacity 180ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      />
      <EdgeLabelRenderer>
        <div
          style={{
            position: "absolute",
            transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
            pointerEvents: "none",
            background: "var(--scrim-label)",
            padding: "5px 9px",
          }}
        >
          <button
            type="button"
            data-testid="graph-edge-label"
            data-edge-id={site.id}
            data-site-path={site.sitePath}
            data-site-line={site.siteLine}
            onClick={(e) => {
              e.stopPropagation();
              onSelectEdge(site);
            }}
            style={
              isSelected
                ? {
                    pointerEvents: "all",
                    background: "linear-gradient(135deg, var(--accent-ice) -30%, var(--accent-cobalt) 72%)",
                  }
                : { pointerEvents: "all" }
            }
            className={`nodrag nopan cm-pressable rounded-md border px-1.5 py-0.5 font-mono text-[10px] cm-tabular leading-none ${
              isSelected
                ? "border-accent text-white cm-shadow-control"
                : `${isDimmed ? "opacity-45 hover:opacity-100" : ""} border-hairline-strong bg-surface text-muted hover:border-accent-border hover:text-ink`
            }`}
            title={`${site.kind} @ ${site.sitePath}:${site.siteLine}`}
          >
            {site.kind} L{site.siteLine}
          </button>
        </div>
      </EdgeLabelRenderer>
    </>
  );
}
