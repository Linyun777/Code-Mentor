import { useEffect, useRef, useState } from "react";
import type { GraphEdge, GraphNode } from "../../api/types";
import {
  applyLayoutResult,
  buildElkGraph,
  fallbackGridPositions,
  type LayoutGuard,
  type LayoutRequest,
  type LayoutResponse,
  type Point,
} from "./graphModel";

export interface LayoutState {
  positions: Record<string, Point>;
  isLayouting: boolean;
  layoutError: string | null;
  layoutVersion: number;
}

export function useElkLayout(
  snapshotId: string | null,
  nodes: GraphNode[],
  edges: GraphEdge[],
): LayoutState {
  const workerRef = useRef<Worker | null>(null);
  const guardRef = useRef<LayoutGuard>({ seq: 0, snapshotId: "" });
  const positionsRef = useRef<Record<string, Point>>({});
  const nodesRef = useRef<GraphNode[]>(nodes);
  nodesRef.current = nodes;

  const [state, setState] = useState<LayoutState>({
    positions: {},
    isLayouting: false,
    layoutError: null,
    layoutVersion: 0,
  });

  // Terminate the ELK worker cleanly on unmount if it was ever created.
  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!snapshotId || nodes.length === 0) {
      guardRef.current = { seq: guardRef.current.seq + 1, snapshotId: snapshotId ?? "" };
      positionsRef.current = {};
      setState((prev) => ({
        positions: {},
        isLayouting: false,
        layoutError: null,
        layoutVersion: prev.layoutVersion + 1,
      }));
      return;
    }

    const nextSeq = guardRef.current.seq + 1;
    const snapChanged = guardRef.current.snapshotId !== snapshotId;
    if (snapChanged) {
      positionsRef.current = {};
    }
    guardRef.current = { seq: nextSeq, snapshotId };

    // Lazily create a single local module worker on the first non-empty layout request.
    let worker = workerRef.current;
    if (!worker) {
      worker = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<LayoutResponse>) => {
        const outcome = applyLayoutResult(
          guardRef.current,
          event.data,
          nodesRef.current,
          positionsRef.current,
        );
        if (!outcome.applied) return;
        positionsRef.current = outcome.positions;
        setState((prev) => ({
          positions: outcome.positions,
          isLayouting: false,
          layoutError: outcome.error,
          layoutVersion: prev.layoutVersion + 1,
        }));
      };
      worker.onerror = (event) => {
        const fallback = fallbackGridPositions(nodesRef.current, positionsRef.current);
        positionsRef.current = fallback;
        setState((prev) => ({
          positions: fallback,
          isLayouting: false,
          layoutError: event.message || "Layout worker failed",
          layoutVersion: prev.layoutVersion + 1,
        }));
      };
      workerRef.current = worker;
    }

    // Preserve existing positions while layout runs so expansion does not flash blank.
    const interim = fallbackGridPositions(nodes, positionsRef.current);
    positionsRef.current = interim;
    setState((prev) => ({
      ...prev,
      positions: interim,
      isLayouting: true,
      layoutError: null,
    }));

    const payload: LayoutRequest = {
      seq: nextSeq,
      snapshotId,
      graph: buildElkGraph(nodes, edges),
    };
    worker.postMessage(payload);
  }, [snapshotId, nodes, edges]);

  return state;
}
