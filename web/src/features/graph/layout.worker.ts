import ELK from "elkjs/lib/elk.bundled.js";
import type { LayoutRequest, LayoutResponse, Point } from "./graphModel";

const elk = new ELK();

self.onmessage = async (event: MessageEvent<LayoutRequest>) => {
  const { seq, snapshotId, graph } = event.data;
  try {
    const laidOut = await elk.layout(graph);
    const positions: Record<string, Point> = {};
    for (const child of laidOut.children ?? []) {
      positions[child.id] = {
        x: Math.round(child.x ?? 0),
        y: Math.round(child.y ?? 0),
      };
    }
    const reply: LayoutResponse = { seq, snapshotId, positions };
    self.postMessage(reply);
  } catch (error) {
    const reply: LayoutResponse = {
      seq,
      snapshotId,
      positions: {},
      error: error instanceof Error ? error.message : "ELK layout failed",
    };
    self.postMessage(reply);
  }
};
