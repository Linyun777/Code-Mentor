import { useEffect, useRef } from "react";
import type { editor as MonacoEditor } from "monaco-editor/editor";
import type { EvidenceResponse, SourceRange } from "../../api/types";
import { getStageThemeSnapshot, monacoThemeForStage, useStageTheme } from "../../app/theme";
import { resolveHighlightRange } from "../semantic/semanticModel";
import { applyEvidenceRangeHighlight, CODEMENTOR_EDITOR_OPTIONS, ensureMonacoSetup } from "./monacoSetup";
import { getReaderPrefsSnapshot, useReaderPrefs } from "./readerPrefs";

export interface LiveSelectionSnapshot {
  snapshotId: string;
  evidenceId: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
  selectedText: string;
}

declare global {
  interface Window {
    __CODEMENTOR_MONACO_SELECTION__?: LiveSelectionSnapshot | null;
  }
}

export interface SourceMonacoViewerProps {
  snapshotId: string | null;
  evidenceId: string | null;
  data: EvidenceResponse | null;
  highlightRange: SourceRange | null;
  visible: boolean;
  onSelectionChange: (selection: LiveSelectionSnapshot | null) => void;
  onRangeError: (error: string | null) => void;
  onFirstVisibleSource?: () => void;
}

export default function SourceMonacoViewer({
  snapshotId,
  evidenceId,
  data,
  highlightRange,
  visible,
  onSelectionChange,
  onRangeError,
  onFirstVisibleSource,
}: SourceMonacoViewerProps) {
  const [stageTheme] = useStageTheme();
  const { prefs } = useReaderPrefs();
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const decorationsRef = useRef<MonacoEditor.IEditorDecorationsCollection | null>(null);
  const modelsRef = useRef<Map<string, MonacoEditor.ITextModel>>(new Map());
  const activeKeyRef = useRef<{ snapshotId: string | null; evidenceId: string | null }>({
    snapshotId,
    evidenceId,
  });
  activeKeyRef.current = { snapshotId, evidenceId };
  const onSelectionRef = useRef(onSelectionChange);
  onSelectionRef.current = onSelectionChange;
  const onRangeErrorRef = useRef(onRangeError);
  onRangeErrorRef.current = onRangeError;
  const reportedVisibleRef = useRef<string | null>(null);

  // Initialize Monaco Editor once on first readable content (offline local worker + Monarch TS only).
  useEffect(() => {
    const monaco = ensureMonacoSetup();
    if (!containerRef.current) return;

    const instance = monaco.editor.create(containerRef.current, {
      ...CODEMENTOR_EDITOR_OPTIONS,
      value: "",
      language: "typescript",
      theme: monacoThemeForStage(getStageThemeSnapshot()),
      wordWrap: getReaderPrefsSnapshot().wordWrap ? "on" : "off",
    });

    editorRef.current = instance;
    decorationsRef.current = instance.createDecorationsCollection();

    const sub = instance.onDidChangeCursorSelection(() => {
      const sel = instance.getSelection();
      const model = instance.getModel();
      const active = activeKeyRef.current;
      if (!sel || !model || !active.snapshotId || !active.evidenceId) {
        window.__CODEMENTOR_MONACO_SELECTION__ = null;
        onSelectionRef.current(null);
        return;
      }
      const snap: LiveSelectionSnapshot = {
        snapshotId: active.snapshotId,
        evidenceId: active.evidenceId,
        startLineNumber: sel.startLineNumber,
        startColumn: sel.startColumn,
        endLineNumber: sel.endLineNumber,
        endColumn: sel.endColumn,
        selectedText: model.getValueInRange(sel),
      };
      window.__CODEMENTOR_MONACO_SELECTION__ = snap;
      onSelectionRef.current(snap);
    });

    return () => {
      sub.dispose();
      decorationsRef.current?.clear();
      decorationsRef.current = null;
      instance.setModel(null);
      instance.dispose();
      editorRef.current = null;
      for (const model of modelsRef.current.values()) {
        model.dispose();
      }
      modelsRef.current.clear();
      window.__CODEMENTOR_MONACO_SELECTION__ = null;
      onSelectionRef.current(null);
    };
  }, []);

  // Sync Monaco theme seamlessly whenever the dual stage toggles.
  useEffect(() => {
    ensureMonacoSetup().editor.setTheme(monacoThemeForStage(stageTheme));
  }, [stageTheme]);

  // Hot-update word wrap without recreating the editor instance.
  useEffect(() => {
    editorRef.current?.updateOptions({
      wordWrap: prefs.wordWrap ? "on" : "off",
    });
  }, [prefs.wordWrap]);

  // Dispose cached models belonging to old snapshots on snapshot change.
  useEffect(() => {
    for (const [key, model] of modelsRef.current.entries()) {
      if (!snapshotId || !key.startsWith(`${snapshotId}/`)) {
        if (editorRef.current?.getModel() === model) {
          editorRef.current.setModel(null);
        }
        model.dispose();
        modelsRef.current.delete(key);
      }
    }
  }, [snapshotId]);

  // Apply readable evidence or detach immediately when cleared / 409 / error.
  useEffect(() => {
    onRangeErrorRef.current(null);
    decorationsRef.current?.clear();

    const editor = editorRef.current;
    if (!snapshotId || !evidenceId || !data || data.snapshotId !== snapshotId) {
      editor?.setModel(null);
      window.__CODEMENTOR_MONACO_SELECTION__ = null;
      onSelectionRef.current(null);
      return;
    }
    if (!editor) return;

    const monaco = ensureMonacoSetup();
    const modelKey = `${data.snapshotId}/${data.contentHash}/${data.path}`;
    let model = modelsRef.current.get(modelKey);
    if (!model || model.isDisposed()) {
      const uri = monaco.Uri.parse(
        `inmemory://codementor/${encodeURIComponent(data.snapshotId)}/${encodeURIComponent(data.contentHash)}/${data.path}`,
      );
      const existing = monaco.editor.getModel(uri);
      model = existing ?? monaco.editor.createModel(data.text, "typescript", uri);
      modelsRef.current.set(modelKey, model);
    }

    if (editor.getModel() !== model) {
      editor.setModel(model);
    }

    const resolved = resolveHighlightRange(data.range, highlightRange, data.text);
    const err = applyEvidenceRangeHighlight(monaco, editor, decorationsRef.current, resolved.range);
    if (err) {
      onRangeErrorRef.current(err);
      return;
    }

    const visibleKey = `${data.snapshotId}:${evidenceId}`;
    if (reportedVisibleRef.current !== visibleKey) {
      reportedVisibleRef.current = visibleKey;
      onFirstVisibleSource?.();
    }
  }, [snapshotId, evidenceId, data, highlightRange, onFirstVisibleSource]);

  return (
    <div
      ref={containerRef}
      data-testid="monaco-container"
      className={`h-full w-full ${visible ? "block" : "hidden"}`}
    />
  );
}
