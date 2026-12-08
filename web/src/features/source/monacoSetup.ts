import "monaco-editor/editor/browser/coreCommands";
import "monaco-editor/editor/browser/widget/codeEditor/codeEditorWidget";
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching";
import "monaco-editor/editor/contrib/clipboard/browser/clipboard";
import "monaco-editor/editor/contrib/find/browser/findController";
import "monaco-editor/editor/contrib/folding/browser/folding";
import "monaco-editor/editor/contrib/lineSelection/browser/lineSelection";
import "monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter";
import "monaco-editor/languages/definitions/typescript/register";
import * as monaco from "monaco-editor/editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import type { SourceRange } from "../../api/types";

export const CODEMENTOR_MONO_FONT =
  '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, Consolas, monospace';

export const CODEMENTOR_EDITOR_OPTIONS = {
  readOnly: true,
  domReadOnly: true,
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  unusualLineTerminators: "off" as const,
  renderWhitespace: "selection" as const,
  fontFamily: CODEMENTOR_MONO_FONT,
  fontSize: 12.5,
  lineHeight: 20,
  lineNumbersMinChars: 4,
  folding: false,
  glyphMargin: false,
  overviewRulerLanes: 0,
  overviewRulerBorder: false,
  hideCursorInOverviewRuler: true,
  renderLineHighlight: "line" as const,
  scrollbar: {
    verticalScrollbarSize: 6,
    horizontalScrollbarSize: 6,
    useShadows: false,
  },
  padding: { top: 10, bottom: 10 },
};

let initialized = false;

export function ensureMonacoSetup(): typeof monaco {
  if (!initialized) {
    initialized = true;
    const scope = globalThis as typeof globalThis & {
      MonacoEnvironment?: { getWorker: (_moduleId: string, _label: string) => Worker };
    };
    scope.MonacoEnvironment = {
      getWorker() {
        return new EditorWorker();
      },
    };
    monaco.editor.defineTheme("codementor-light", {
      base: "vs",
      inherit: true,
      rules: [
        { token: "", foreground: "0B0D12" },
        { token: "comment", foreground: "848D9E", fontStyle: "italic" },
        { token: "keyword", foreground: "1D4ED8" },
        { token: "keyword.flow", foreground: "1D4ED8" },
        { token: "type", foreground: "0F172A", fontStyle: "bold" },
        { token: "type.identifier", foreground: "1E293B", fontStyle: "bold" },
        { token: "string", foreground: "3B475C" },
        { token: "number", foreground: "0369A1" },
        { token: "regexp", foreground: "0369A1" },
        { token: "delimiter", foreground: "64748B" },
        { token: "operator", foreground: "4E5666" },
        { token: "identifier", foreground: "0B0D12" },
      ],
      colors: {
        "editor.background": "#FFFFFF",
        "editor.foreground": "#0B0D12",
        "editor.lineHighlightBackground": "#F8F9FB",
        "editor.selectionBackground": "#1D4ED824",
        "editor.inactiveSelectionBackground": "#1D4ED814",
        "editorLineNumber.foreground": "#94A3B8",
        "editorLineNumber.activeForeground": "#1D4ED8",
        "editorGutter.background": "#FFFFFF",
        "editorIndentGuide.background1": "#E9EDF3",
        "scrollbarSlider.background": "#0B0D1222",
        "scrollbarSlider.hoverBackground": "#0B0D123A",
        "scrollbarSlider.activeBackground": "#1D4ED866",
        "diffEditor.insertedTextBackground": "#15803D1A",
        "diffEditor.removedTextBackground": "#DC26261A",
        "diffEditor.insertedLineBackground": "#15803D0E",
        "diffEditor.removedLineBackground": "#DC26260E",
      },
    });
    monaco.editor.defineTheme("codementor-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "", foreground: "F4F6FA" },
        { token: "comment", foreground: "636E82", fontStyle: "italic" },
        { token: "keyword", foreground: "7CC4FA" },
        { token: "keyword.flow", foreground: "7CC4FA" },
        { token: "type", foreground: "E2E8F0", fontStyle: "bold" },
        { token: "type.identifier", foreground: "CBD5E1", fontStyle: "bold" },
        { token: "string", foreground: "A8B5C8" },
        { token: "number", foreground: "93D5FF" },
        { token: "regexp", foreground: "93D5FF" },
        { token: "delimiter", foreground: "768096" },
        { token: "operator", foreground: "949EAE" },
        { token: "identifier", foreground: "F4F6FA" },
      ],
      colors: {
        "editor.background": "#050608",
        "editor.foreground": "#F4F6FA",
        "editor.lineHighlightBackground": "#0D1017",
        "editor.selectionBackground": "#3B82F636",
        "editor.inactiveSelectionBackground": "#3B82F61E",
        "editorLineNumber.foreground": "#5E677A",
        "editorLineNumber.activeForeground": "#93D5FF",
        "editorGutter.background": "#050608",
        "editorIndentGuide.background1": "#181D27",
        "scrollbarSlider.background": "#F4F6FA20",
        "scrollbarSlider.hoverBackground": "#F4F6FA3A",
        "scrollbarSlider.activeBackground": "#3B82F677",
        "diffEditor.insertedTextBackground": "#10B98126",
        "diffEditor.removedTextBackground": "#EF444426",
        "diffEditor.insertedLineBackground": "#10B98112",
        "diffEditor.removedLineBackground": "#EF444412",
      },
    });
  }
  return monaco;
}

export type MonacoNamespace = typeof monaco;

export function formatSourceRange(range: SourceRange): string {
  return `L${range.startLineNumber}:${range.startColumn}–L${range.endLineNumber}:${range.endColumn}`;
}

export function applyEvidenceRangeHighlight(
  monacoNs: MonacoNamespace,
  editor: monaco.editor.IStandaloneCodeEditor,
  decorations: monaco.editor.IEditorDecorationsCollection | null,
  span: SourceRange,
): string | null {
  const model = editor.getModel();
  if (!model) return null;
  const lineCount = model.getLineCount();
  const validLines =
    span.startLineNumber >= 1 &&
    span.endLineNumber >= span.startLineNumber &&
    span.endLineNumber <= lineCount;
  const validCols =
    validLines &&
    span.startColumn >= 1 &&
    span.startColumn <= model.getLineMaxColumn(span.startLineNumber) &&
    span.endColumn >= 1 &&
    span.endColumn <= model.getLineMaxColumn(span.endLineNumber);

  if (!validCols) {
    decorations?.clear();
    return `证据范围 ${formatSourceRange(span)} 超出文件边界（总行数 ${lineCount}）。`;
  }

  const range = new monacoNs.Range(
    span.startLineNumber,
    span.startColumn,
    span.endLineNumber,
    span.endColumn,
  );
  editor.setSelection(range);
  if (span.endColumn <= 90) {
    editor.revealLineInCenter(span.startLineNumber, monacoNs.editor.ScrollType.Immediate);
    editor.setScrollLeft(0, monacoNs.editor.ScrollType.Immediate);
  } else {
    editor.revealRangeInCenter(range, monacoNs.editor.ScrollType.Immediate);
  }
  decorations?.set([
    {
      range,
      options: {
        className: "cm-evidence-highlight",
        inlineClassName: "cm-evidence-inline",
        stickiness: monacoNs.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
      },
    },
  ]);
  return null;
}
