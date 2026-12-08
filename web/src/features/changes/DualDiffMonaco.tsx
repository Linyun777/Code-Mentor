import { useCallback, useEffect, useRef, useState } from "react";
import type { editor as MonacoEditor } from "monaco-editor/editor";
import type { EvidenceResponse, SourceRange } from "../../api/types";
import { getStageThemeSnapshot, monacoThemeForStage, useStageTheme } from "../../app/theme";
import { ensureMonacoDiffSetup } from "../source/monacoDiffSetup";
import { applyEvidenceRangeHighlight, CODEMENTOR_EDITOR_OPTIONS } from "../source/monacoSetup";
import { getReaderPrefsSnapshot, useReaderPrefs } from "../source/readerPrefs";
import type { DiffSideSelectionSnapshot } from "./DiffEvidencePanel";

export interface DualDiffMonacoProps {
  oldData: EvidenceResponse;
  oldEvidenceId: string;
  oldRange: SourceRange;
  newData: EvidenceResponse;
  newEvidenceId: string;
  newRange: SourceRange;
  onSelectionChange: (
    original: DiffSideSelectionSnapshot | null,
    modified: DiffSideSelectionSnapshot | null,
  ) => void;
}

export default function DualDiffMonaco({
  oldData,
  oldEvidenceId,
  oldRange,
  newData,
  newEvidenceId,
  newRange,
  onSelectionChange,
}: DualDiffMonacoProps) {
  const [stageTheme] = useStageTheme();
  const { prefs } = useReaderPrefs();
  const containerRef = useRef<HTMLDivElement>(null);
  const diffEditorRef = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null);
  const origDecoRef = useRef<MonacoEditor.IEditorDecorationsCollection | null>(null);
  const modDecoRef = useRef<MonacoEditor.IEditorDecorationsCollection | null>(null);
  const ownedModelsRef = useRef<{
    original: MonacoEditor.ITextModel | null;
    modified: MonacoEditor.ITextModel | null;
  }>({ original: null, modified: null });
  const activeMetaRef = useRef({
    oldSnapshotId: oldData.snapshotId,
    oldEvidenceId,
    newSnapshotId: newData.snapshotId,
    newEvidenceId,
  });
  activeMetaRef.current = {
    oldSnapshotId: oldData.snapshotId,
    oldEvidenceId,
    newSnapshotId: newData.snapshotId,
    newEvidenceId,
  };
  const onSelectionRef = useRef(onSelectionChange);
  onSelectionRef.current = onSelectionChange;

  const [rangeError, setRangeError] = useState<string | null>(null);

  const emitLiveSelections = useCallback(() => {
    const diff = diffEditorRef.current;
    if (!diff) return;
    const meta = activeMetaRef.current;
    const readEditorSelection = (
      ed: MonacoEditor.IStandaloneCodeEditor,
      snapshotId: string,
      evidenceId: string,
    ): DiffSideSelectionSnapshot | null => {
      const sel = ed.getSelection();
      const model = ed.getModel();
      if (!sel || !model) return null;
      return {
        snapshotId,
        evidenceId,
        startLineNumber: sel.startLineNumber,
        startColumn: sel.startColumn,
        endLineNumber: sel.endLineNumber,
        endColumn: sel.endColumn,
        selectedText: model.getValueInRange(sel),
      };
    };
    onSelectionRef.current(
      readEditorSelection(diff.getOriginalEditor(), meta.oldSnapshotId, meta.oldEvidenceId),
      readEditorSelection(diff.getModifiedEditor(), meta.newSnapshotId, meta.newEvidenceId),
    );
  }, []);

  useEffect(() => {
    const monaco = ensureMonacoDiffSetup();
    if (!containerRef.current) return;

    const initialPrefs = getReaderPrefsSnapshot();
    const diffEditor = monaco.editor.createDiffEditor(containerRef.current, {
      ...CODEMENTOR_EDITOR_OPTIONS,
      theme: monacoThemeForStage(getStageThemeSnapshot()),
      originalEditable: false,
      renderSideBySide: initialPrefs.diffViewMode === "side-by-side",
      useInlineViewWhenSpaceIsLimited: false,
      wordWrap: initialPrefs.wordWrap ? "on" : "off",
      diffWordWrap: initialPrefs.wordWrap ? "on" : "off",
      hideUnchangedRegions: { enabled: initialPrefs.hideUnchangedRegions },
      enableSplitViewResizing: true,
      ignoreTrimWhitespace: false,
      renderIndicators: false,
      renderMarginRevertIcon: false,
      renderOverviewRuler: false,
    });
    diffEditorRef.current = diffEditor;
    origDecoRef.current = diffEditor.getOriginalEditor().createDecorationsCollection();
    modDecoRef.current = diffEditor.getModifiedEditor().createDecorationsCollection();

    const subOrig = diffEditor.getOriginalEditor().onDidChangeCursorSelection(emitLiveSelections);
    const subMod = diffEditor.getModifiedEditor().onDidChangeCursorSelection(emitLiveSelections);

    return () => {
      subOrig.dispose();
      subMod.dispose();
      origDecoRef.current?.clear();
      modDecoRef.current?.clear();
      origDecoRef.current = null;
      modDecoRef.current = null;
      // Detach models before disposing them.
      diffEditor.setModel(null);
      diffEditor.dispose();
      diffEditorRef.current = null;
      ownedModelsRef.current.original?.dispose();
      ownedModelsRef.current.modified?.dispose();
      ownedModelsRef.current = { original: null, modified: null };
      onSelectionRef.current(null, null);
    };
  }, [emitLiveSelections]);

  useEffect(() => {
    ensureMonacoDiffSetup().editor.setTheme(monacoThemeForStage(stageTheme));
  }, [stageTheme]);

  useEffect(() => {
    diffEditorRef.current?.updateOptions({
      renderSideBySide: prefs.diffViewMode === "side-by-side",
      useInlineViewWhenSpaceIsLimited: false,
      wordWrap: prefs.wordWrap ? "on" : "off",
      diffWordWrap: prefs.wordWrap ? "on" : "off",
      hideUnchangedRegions: { enabled: prefs.hideUnchangedRegions },
    });
  }, [prefs.diffViewMode, prefs.wordWrap, prefs.hideUnchangedRegions]);

  useEffect(() => {
    const monaco = ensureMonacoDiffSetup();
    const diffEditor = diffEditorRef.current;
    if (!diffEditor) return;

    origDecoRef.current?.clear();
    modDecoRef.current?.clear();

    const prevOrig = ownedModelsRef.current.original;
    const prevMod = ownedModelsRef.current.modified;
    diffEditor.setModel(null);
    prevOrig?.dispose();
    prevMod?.dispose();
    ownedModelsRef.current = { original: null, modified: null };

    const origUri = monaco.Uri.parse(
      `inmemory://codementor-diff/old/${encodeURIComponent(oldData.snapshotId)}/${encodeURIComponent(oldData.contentHash)}/${oldData.path}`,
    );
    const modUri = monaco.Uri.parse(
      `inmemory://codementor-diff/new/${encodeURIComponent(newData.snapshotId)}/${encodeURIComponent(newData.contentHash)}/${newData.path}`,
    );
    monaco.editor.getModel(origUri)?.dispose();
    monaco.editor.getModel(modUri)?.dispose();

    const origModel = monaco.editor.createModel(oldData.text, "typescript", origUri);
    const modModel = monaco.editor.createModel(newData.text, "typescript", modUri);
    ownedModelsRef.current = { original: origModel, modified: modModel };
    diffEditor.setModel({ original: origModel, modified: modModel });

    const errOrig = applyEvidenceRangeHighlight(
      monaco,
      diffEditor.getOriginalEditor(),
      origDecoRef.current,
      oldRange,
    );
    const errMod = applyEvidenceRangeHighlight(
      monaco,
      diffEditor.getModifiedEditor(),
      modDecoRef.current,
      newRange,
    );
    setRangeError([errOrig, errMod].filter(Boolean).join(" ") || null);
    emitLiveSelections();
  }, [oldData, oldEvidenceId, oldRange, newData, newEvidenceId, newRange, emitLiveSelections]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {rangeError && (
        <div className="border-b border-danger-border bg-danger-tint px-3 py-1 text-[11px] text-danger">
          {rangeError}
        </div>
      )}
      <div
        ref={containerRef}
        data-testid="monaco-diff-container"
        className="min-h-0 flex-1 w-full"
      />
    </div>
  );
}
