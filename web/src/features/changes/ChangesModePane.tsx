import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { LAYOUT_BOUNDS } from "../../app/layoutSizes";
import { SplitHandle } from "../../components/SplitHandle";
import { KnowledgeRecallView, type KnowledgeRecallViewProps } from "../knowledge/KnowledgeRecallView";
import { ChangesListPanel, type ChangesListPanelProps } from "./ChangesListPanel";
import { ChangesWorkspace, type ChangesPaneFocus, type ChangesWorkspaceProps } from "./ChangesView";

function isFormFieldFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "SELECT") return true;
  if (tag === "TEXTAREA") return !target.classList.contains("inputarea");
  return target.isContentEditable;
}

export interface ChangesModePaneProps {
  leftWidth: number;
  onChangeLeftWidth: (next: number) => void;
  onResetLeftWidth: () => void;
  escapeBlocked?: boolean;
  repoPanel: ReactNode;
  listProps: Omit<ChangesListPanelProps, "knowledgeContent">;
  recallProps: KnowledgeRecallViewProps;
  workspaceProps: Omit<ChangesWorkspaceProps, "paneFocus" | "onChangePaneFocus">;
}

export default function ChangesModePane({
  leftWidth,
  onChangeLeftWidth,
  onResetLeftWidth,
  escapeBlocked = false,
  repoPanel,
  listProps,
  recallProps,
  workspaceProps,
}: ChangesModePaneProps) {
  const leftRef = useRef<HTMLElement>(null);
  const [paneFocus, setPaneFocus] = useState<ChangesPaneFocus>("split");
  const diffExpanded = paneFocus === "diff";

  useEffect(() => {
    if (!diffExpanded || escapeBlocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isFormFieldFocused(event.target)) return;
      setPaneFocus("split");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [diffExpanded, escapeBlocked]);

  return (
    <main className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <aside
        ref={leftRef}
        data-testid="changes-left-pane"
        style={{ "--pane-w": `${leftWidth}px` } as CSSProperties}
        className={
          diffExpanded
            ? "hidden"
            : "flex min-h-0 w-full flex-col border-b border-hairline bg-stage lg:w-auto lg:min-w-[220px] lg:grow-0 lg:shrink lg:basis-[var(--pane-w)] lg:border-b-0"
        }
      >
        {repoPanel}
        <ChangesListPanel
          {...listProps}
          knowledgeContent={<KnowledgeRecallView {...recallProps} />}
        />
      </aside>
      {!diffExpanded && (
        <SplitHandle
          testId="changes-left-resizer"
          ariaLabel="拖动调整左侧变更列表宽度"
          value={leftWidth}
          min={LAYOUT_BOUNDS.changesLeft.min}
          max={LAYOUT_BOUNDS.changesLeft.max}
          direction={1}
          measureStart={() => leftRef.current?.getBoundingClientRect().width ?? null}
          onChange={onChangeLeftWidth}
          onReset={onResetLeftWidth}
        />
      )}
      <div
        className={
          diffExpanded
            ? "flex min-h-0 min-w-0 flex-1 flex-col"
            : "flex min-h-0 min-w-0 flex-1 flex-col lg:min-w-[360px] lg:basis-[360px] lg:grow lg:shrink-0"
        }
      >
        <ChangesWorkspace
          {...workspaceProps}
          paneFocus={paneFocus}
          onChangePaneFocus={setPaneFocus}
        />
      </div>
    </main>
  );
}
