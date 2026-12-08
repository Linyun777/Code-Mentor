import { useCallback, useEffect, useRef, useState } from "react";
import type { editor as MonacoEditor } from "monaco-editor/editor";
import type { EvidenceResponse, SourceRange } from "../../api/types";
import { getStageThemeSnapshot, monacoThemeForStage, useStageTheme } from "../../app/theme";
import { applyEvidenceRangeHighlight, CODEMENTOR_EDITOR_OPTIONS, ensureMonacoSetup } from "../source/monacoSetup";
import { getReaderPrefsSnapshot, useReaderPrefs } from "../source/readerPrefs";
import type { DiffSideSelectionSnapshot } from "./DiffEvidencePanel";

export interface SingleSideMonacoProps {
  side: "old" | "new";
  data: EvidenceResponse;
  evidenceId: string;
  highlightRange: SourceRange;
  onSelectionChange: (selection: DiffSideSelectionSnapshot | null) => void;
}

export default function SingleSideMonaco({
  side,
  data,
  evidenceId,
  highlightRange,
  onSelectionChange,
}: SingleSideMonacoProps) {
  const [stageTheme] = useStageTheme();
  const { prefs } = useReaderPrefs();
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const decoRef = useRef<MonacoEditor.IEditorDecorationsCollection | null>(null);
  const ownedModelRef = useRef<MonacoEditor.ITextModel | null>(null);
  const metaRef = useRef({ snapshotId: data.snapshotId, evidenceId });
  metaRef.current = { snapshotId: data.snapshotId, evidenceId };
  const onSelRef = useRef(onSelectionChange);
  onSelRef.current = onSelectionChange;

  const [rangeError, setRangeError] = useState<string | null>(null);

  const emitSelection = useCallback(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const sel = ed.getSelection();
    const model = ed.getModel();
    if (!sel || !model) {
      onSelRef.current(null);
      return;
    }
    onSelRef.current({
      snapshotId: metaRef.current.snapshotId,
      evidenceId: metaRef.current.evidenceId,
      startLineNumber: sel.startLineNumber,
      startColumn: sel.startColumn,
      endLineNumber: sel.endLineNumber,
      endColumn: sel.endColumn,
      selectedText: model.getValueInRange(sel),
    });
  }, []);

  useEffect(() => {
    const monaco = ensureMonacoSetup();
    if (!containerRef.current) return;

    const editor = monaco.editor.create(containerRef.current, {
      ...CODEMENTOR_EDITOR_OPTIONS,
      value: "",
      language: "typescript",
      theme: monacoThemeForStage(getStageThemeSnapshot()),
      wordWrap: getReaderPrefsSnapshot().wordWrap ? "on" : "off",
    });
    editorRef.current = editor;
    decoRef.current = editor.createDecorationsCollection();
    const sub = editor.onDidChangeCursorSelection(emitSelection);

    return () => {
      sub.dispose();
      decoRef.current?.clear();
      decoRef.current = null;
      editor.setModel(null);
      editor.dispose();
      editorRef.current = null;
      ownedModelRef.current?.dispose();
      ownedModelRef.current = null;
      onSelRef.current(null);
    };
  }, [emitSelection]);

  useEffect(() => {
    ensureMonacoSetup().editor.setTheme(monacoThemeForStage(stageTheme));
  }, [stageTheme]);

  useEffect(() => {
    editorRef.current?.updateOptions({
      wordWrap: prefs.wordWrap ? "on" : "off",
    });
  }, [prefs.wordWrap]);

  useEffect(() => {
    const monaco = ensureMonacoSetup();
    const editor = editorRef.current;
    if (!editor) return;

    decoRef.current?.clear();
    const prevModel = ownedModelRef.current;
    editor.setModel(null);
    prevModel?.dispose();
    ownedModelRef.current = null;

    const uri = monaco.Uri.parse(
      `inmemory://codementor-single/${side}/${encodeURIComponent(data.snapshotId)}/${encodeURIComponent(data.contentHash)}/${data.path}`,
    );
    monaco.editor.getModel(uri)?.dispose();
    const model = monaco.editor.createModel(data.text, "typescript", uri);
    ownedModelRef.current = model;
    editor.setModel(model);

    const err = applyEvidenceRangeHighlight(monaco, editor, decoRef.current, highlightRange);
    setRangeError(err);
    emitSelection();
  }, [side, data, evidenceId, highlightRange, emitSelection]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {rangeError && (
        <div className="border-b border-danger-border bg-danger-tint px-2.5 py-1 text-[10px] text-danger">
          {rangeError}
        </div>
      )}
      <div
        ref={containerRef}
        data-testid={`monaco-single-${side}`}
        className="min-h-0 flex-1 w-full"
      />
    </div>
  );
}
